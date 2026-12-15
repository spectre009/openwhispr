// One backup job, in the app that runs it (main process). The order:
//   destination checked → guard held → database snapshot (recordings pinned) → settings read →
//   keys sealed (only with a passphrase) → members planned from one listing per folder →
//   free space checked → worker writes and verifies `<name>.partial` → renamed → receipt.
// Everything it touches is injected, so tests drive it with a fake worker and folders.

const fs = require("fs");
const path = require("path");
const { snapshotDatabase } = require("./dbSnapshot");
const { pickPortableSettings } = require("./settingsCatalog");
const { selectSecrets, sealKeys } = require("./keysBundle");
const { archiveName, SCHEMA, CATEGORIES } = require("./manifest");
const { EXIT } = require("./jobs");
const { isDegraded } = require("./inventory");
const { pruneSet } = require("./pruneSet");
const { transcriptionIdFromAudioFile } = require("../audioFileNames");

const SETTINGS_SCHEMA = "openwhispr-settings/v1";
const FREE_SPACE_MARGIN = 64 * 1024 * 1024;

class BackupFailure extends Error {
  constructor(message, code, outcome = "failed") {
    super(message);
    this.code = code;
    this.outcome = outcome;
  }
}

function checkDestination(dir, jobId) {
  let stats;
  try {
    stats = fs.statSync(dir);
  } catch {
    throw new BackupFailure(
      `The backup folder isn't available: ${dir}`,
      "BACKUP_DESTINATION_MISSING",
      "destination"
    );
  }
  if (!stats.isDirectory()) {
    throw new BackupFailure(
      `The backup destination isn't a folder: ${dir}`,
      "BACKUP_DESTINATION_MISSING",
      "destination"
    );
  }
  const probe = path.join(dir, `.openwhispr-write-test-${jobId}`);
  try {
    fs.writeFileSync(probe, "", { flag: "wx" });
    fs.rmSync(probe, { force: true });
  } catch {
    throw new BackupFailure(
      `OpenWhispr can't write to ${dir}`,
      "BACKUP_DESTINATION_READONLY",
      "destination"
    );
  }
}

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function summarize(omissions) {
  const byReason = {};
  for (const o of omissions) {
    const key = `${o.category}:${o.reason}`;
    byReason[key] = (byReason[key] ?? 0) + 1;
  }
  return byReason;
}

/** `OpenWhispr-backup-status_<set>.json` in the destination, written atomically; never throws. */
function writeStatusFile(dir, setId, status) {
  const file = path.join(dir, `OpenWhispr-backup-status_${setId}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

function createBackupEngine(deps) {
  const {
    jobs,
    guard,
    getDatabase,
    Database,
    userData,
    audioDir,
    logsDir,
    skillsDir,
    readEnvFile,
    readSecrets,
    secretKeys,
    readSettings,
    startWorker,
    appInfo,
    computerName,
    osName,
    inventory = null,
    now = () => new Date(),
    log = () => {},
  } = deps;

  let current = null;

  /**
   * `retention` ({ daily, weekly, monthly, capBytes|null }) comes from the service's committed
   * nightly settings, never from a request file; with it, a complete run prunes its set.
   */
  async function run(request, { passphrase, onProgress = () => {}, signal, retention } = {}) {
    const jobId = request.id;
    const categories = { ...request.categories };
    const omissions = [];
    const staging = path.join(userData, "backups", `.staging-${jobId}`);
    let partialPath = null;
    let release = null;
    let worker = null;
    const report = (p) => {
      try {
        onProgress(p);
      } catch {}
    };
    const checkCancelled = () => {
      if (signal?.aborted)
        throw new BackupFailure("The backup was cancelled", "BACKUP_CANCELLED", "cancelled");
    };

    try {
      if (categories.keys && (typeof passphrase !== "string" || passphrase.length === 0)) {
        throw new BackupFailure(
          "API keys are backed up only with a passphrase",
          "KEYS_PASSPHRASE_REQUIRED"
        );
      }
      checkDestination(request.destination, jobId);
      try {
        release = guard.hold(jobId);
      } catch {
        throw new BackupFailure("Another backup is running", "BACKUP_RUNNING", "busy");
      }
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });

      // The moment the backup describes: a nightly slot counts as covered only by a backup whose
      // copy of the data was taken at or after it.
      const snapshotAt = now();

      // Database, and the recordings it names.
      let stagedDb = null;
      let pinned = new Set();
      if (categories.history) {
        report({ phase: "snapshot" });
        const snap = await snapshotDatabase(getDatabase(), staging, { Database });
        stagedDb = snap.file;
        if (categories.recordings) pinned = snap.pinnedIds;
      }
      guard.pin(pinned);
      checkCancelled();

      const recordings = [];
      const missingAudioIds = [];
      if (categories.recordings && pinned.size > 0) {
        const found = new Map();
        for (const name of fs.readdirSync(audioDir)) {
          if (!name.endsWith(".webm")) continue;
          const id = transcriptionIdFromAudioFile(name);
          if (id !== null && pinned.has(id) && !found.has(id)) found.set(id, name);
        }
        for (const id of pinned) {
          const name = found.get(id);
          if (name) recordings.push({ id, name, source: path.join(audioDir, name) });
          else missingAudioIds.push(id);
        }
      }

      // Settings: the renderer's portable keys plus .env's.
      let settingsJson = null;
      if (categories.settings) {
        report({ phase: "settings" });
        const read = await readSettings().catch(() => null);
        if (read && read.localStorage && typeof read.localStorage === "object") {
          const picked = pickPortableSettings({
            localStorage: read.localStorage,
            env: readEnvFile(),
            secretKeys,
          });
          settingsJson = Buffer.from(
            JSON.stringify(
              { schema: SETTINGS_SCHEMA, ...picked.settings, unknown: picked.unknown },
              null,
              2
            )
          );
          if (picked.unknown.length)
            log("Backup left out unrecognized settings", { unknown: picked.unknown });
        } else {
          omissions.push({ category: "settings", reason: "settings-unavailable" });
        }
      }
      checkCancelled();

      // Keys, sealed here: only ciphertext reaches the worker.
      let keysEnc = null;
      let keysCount = 0;
      if (categories.keys) {
        const { values, omitted } = selectSecrets(readSecrets(), secretKeys);
        for (const o of omitted) omissions.push({ category: "keys", reason: o.reason });
        keysCount = Object.keys(values).length;
        if (keysCount > 0) keysEnc = await sealKeys(values, passphrase);
        else {
          categories.keys = false;
          omissions.push({ category: "keys", reason: "no-keys" });
        }
      }
      checkCancelled();

      const logs = [];
      if (categories.logs) {
        try {
          for (const name of fs.readdirSync(logsDir)) {
            if (/^debug-.+\.log$/.test(name)) logs.push({ name, source: path.join(logsDir, name) });
          }
        } catch {
          omissions.push({ category: "logs", reason: "unreadable" });
        }
      }

      // Room for it, with a margin.
      const estimate =
        (stagedDb ? sizeOf(stagedDb) : 0) +
        recordings.reduce((s, r) => s + sizeOf(r.source), 0) +
        logs.reduce((s, l) => s + sizeOf(l.source), 0);
      const free = freeBytes(request.destination);
      if (free !== null && free < estimate + FREE_SPACE_MARGIN) {
        throw new BackupFailure(
          `Not enough space in ${request.destination}: about ${Math.ceil(estimate / 1e6)} MB needed`,
          "BACKUP_DESTINATION_FULL",
          "destination"
        );
      }

      const createdAt = now();
      const app = typeof appInfo === "function" ? await appInfo() : appInfo;
      const finalName = archiveName({
        computer: computerName,
        date: createdAt,
        suffix: jobId.slice(-4),
      });
      const finalPath = path.join(request.destination, finalName);
      if (fs.existsSync(finalPath))
        throw new BackupFailure(`${finalName} already exists`, "BACKUP_EXISTS");
      partialPath = `${finalPath}.partial`;

      const plan = {
        partialPath,
        manifestFields: {
          jobId,
          setId: request.setId ?? "manual",
          createdAt: createdAt.toISOString(),
          trigger: request.trigger,
          app,
          source: { computer: computerName, os: osName },
          categories,
        },
        stagedDb,
        recordings,
        missingAudioIds,
        settingsJson,
        skillsDir: categories.settings ? skillsDir : null,
        logs,
        keysEnc,
        keysCount,
        omissions,
      };
      checkCancelled();
      report({ phase: "writing", done: 0, total: estimate });
      worker = startWorker(plan, { onProgress: report });
      current = worker;
      const onAbort = () => worker.cancel();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) worker.cancel();
      let result;
      try {
        result = await worker.done;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        current = null;
      }
      checkCancelled();

      fs.renameSync(partialPath, finalPath);
      partialPath = null;
      const complete = result.omissions.length === 0;
      const degraded = isDegraded(result.omissions);
      const setId = request.setId ?? "manual";
      const warnings = [];

      // Everything after the rename is bookkeeping: a failure is a warning, never a failed backup.
      if (inventory) {
        try {
          const stat = fs.statSync(finalPath);
          inventory.recordPublication({
            jobId,
            setId,
            trigger: request.trigger,
            destination: request.destination,
            file: finalName,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            snapshotAt: snapshotAt.toISOString(),
            categories: CATEGORIES.filter((c) => categories[c]),
            omissions: [...new Set(result.omissions.map((o) => o.reason))],
            degraded,
          });
        } catch {
          warnings.push({ code: "inventory-unwritable" });
        }
      }

      let pruned = [];
      if (retention && inventory && !degraded) {
        report({ phase: "pruning" });
        const outcome = await pruneSet({
          inventory,
          destination: request.destination,
          setId,
          policy: retention,
          justPublished: jobId,
          now: now(),
        });
        pruned = outcome.pruned;
        warnings.push(...outcome.warnings);
      }
      if (retention) {
        const written = writeStatusFile(request.destination, setId, {
          setId,
          computer: computerName,
          lastRun: {
            jobId,
            finishedAt: now().toISOString(),
            outcome: complete ? "complete" : "omissions",
            archive: finalName,
            size: result.size,
            members: result.members,
            omissions: result.omissions.length,
          },
        });
        if (!written) warnings.push({ code: "status-unwritable" });
      }

      const receipt = jobs.writeReceipt(jobId, {
        outcome: complete ? "complete" : "omissions",
        exitCode: complete ? EXIT.complete : EXIT.omissions,
        archive: finalPath,
        size: result.size,
        members: result.members,
        categories,
        omissions: result.omissions.length,
        omissionSummary: summarize(result.omissions),
        degraded,
        snapshotAt: snapshotAt.toISOString(),
        ...(retention ? { pruned } : {}),
        ...(warnings.length ? { warnings } : {}),
        schema: SCHEMA,
      });
      log("Backup finished", {
        jobId,
        outcome: receipt.outcome,
        size: result.size,
        members: result.members,
        pruned: pruned.length,
        warnings: warnings.map((w) => w.code),
      });
      return receipt;
    } catch (error) {
      const failure =
        error instanceof BackupFailure
          ? error
          : signal?.aborted || error?.code === "BACKUP_CANCELLED"
            ? new BackupFailure("The backup was cancelled", "BACKUP_CANCELLED", "cancelled")
            : new BackupFailure(error?.message ?? String(error), error?.code ?? "BACKUP_FAILED");
      log("Backup failed", { jobId, code: failure.code, outcome: failure.outcome });
      return jobs.writeReceipt(jobId, {
        outcome: failure.outcome,
        exitCode: EXIT[failure.outcome] ?? EXIT.failed,
        error: { code: failure.code, message: failure.message },
      });
    } finally {
      // The worker has exited by now (done settles after exit), so the partial file is free.
      if (partialPath) fs.rmSync(partialPath, { force: true });
      fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      release?.();
    }
  }

  return {
    run,
    pause: () => current?.pause(),
    resume: () => current?.resume(),
    isRunning: () => current !== null,
  };
}

module.exports = { createBackupEngine, BackupFailure, SETTINGS_SCHEMA };
