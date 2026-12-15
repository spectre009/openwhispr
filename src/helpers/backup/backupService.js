// Settings › Data › Backups in main: runs one backup at a time, whoever asks (the UI, or a
// request file the CLI or the nightly task wrote and nudged the app about). While a job runs it
// rewrites the job's progress file every second (the waiter's heartbeat), pauses the worker
// while a dictation records or processes, and broadcasts backup-progress / backup-finished.
// A nightly request is never trusted for what it backs up or deletes: its folder, categories, set
// and retention come from the committed nightly settings, and it runs only if its slot is still
// due. A job whose progress stops moving for 15 minutes (not paused) is cancelled.

const fs = require("fs");
const path = require("path");
const { createBackupJobs, newJobId, isJobId } = require("./jobs");
const { createBackupEngine } = require("./engine");
const { startBackupWorker } = require("./backupWorkerClient");
const { ZipReader } = require("./zip64");
const { ARCHIVE_NAME_PATTERN, MANIFEST_NAME, CATEGORIES } = require("./manifest");
const { createInventory, isDegraded } = require("./inventory");
const { scheduleFromEnv, isDue } = require("./schedule");

const HEARTBEAT_MS = 1000;
const DICTATION_POLL_MS = 500;
const STALL_MS = 15 * 60 * 1000;

/** The engine's retention policy for a nightly schedule. */
function retentionFor(schedule) {
  return {
    daily: schedule.keepDaily,
    weekly: schedule.keepWeekly,
    monthly: schedule.keepMonthly,
    capBytes: schedule.sizeCapGb ? Math.round(schedule.sizeCapGb * 1e9) : null,
  };
}

/** The nightly set's request, from the committed settings. */
function nightlyRequest(id, schedule, trigger) {
  return {
    id,
    trigger,
    setId: schedule.setId,
    categories: Object.fromEntries(CATEGORIES.map((c) => [c, schedule.categories.includes(c)])),
    destination: schedule.destination,
  };
}

/** An archive in `dir` published for job `id` (by its manifest), or null. */
async function findPublishedArchive(dir, id) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!ARCHIVE_NAME_PATTERN.test(name) || !name.endsWith(`_${id.slice(-4)}.zip`)) continue;
    const file = path.join(dir, name);
    let reader;
    try {
      reader = ZipReader.open(file);
      const entry = reader.get(MANIFEST_NAME);
      if (!entry) continue;
      const manifest = JSON.parse(
        (await reader.read(entry, { maxBytes: 16 * 1024 * 1024 })).toString("utf8")
      );
      if (manifest?.jobId === id)
        return {
          archive: file,
          size: fs.statSync(file).size,
          omissions: Array.isArray(manifest.omissions) ? manifest.omissions.length : 0,
          manifest,
        };
    } catch {
      // not ours, or damaged
    } finally {
      reader?.close();
    }
  }
  return null;
}

function createBackupService(deps) {
  const {
    userData,
    getDatabase,
    Database,
    audioDir,
    logsDir,
    skillsDir,
    envFile,
    secretKeys,
    readSecrets,
    settingsReader,
    utilityProcess,
    getAppInfo,
    computerName,
    osName,
    isDictationBusy = () => false,
    broadcast = () => {},
    log = () => {},
    guard,
    now = () => new Date(),
  } = deps;

  const readEnv = () => {
    try {
      return require("dotenv").parse(fs.readFileSync(envFile));
    } catch {
      return {};
    }
  };
  const readSchedule = deps.readSchedule ?? (() => scheduleFromEnv(readEnv()).schedule);
  const jobs = createBackupJobs({ root: path.join(userData, "backups") });
  const inventory = createInventory({ root: path.join(userData, "backups") });
  const engine = createBackupEngine({
    jobs,
    guard,
    getDatabase,
    Database,
    userData,
    audioDir,
    logsDir,
    skillsDir,
    readEnvFile: readEnv,
    inventory,
    now,
    readSecrets,
    secretKeys,
    readSettings: () => settingsReader.read(),
    startWorker:
      deps.startWorker ??
      ((plan, options) => startBackupWorker(plan, { ...options, utilityProcess, log })),
    appInfo: async () => {
      const info = await getAppInfo();
      return {
        version: info?.version || "unknown",
        commit:
          typeof info?.commit === "string" && /^[0-9a-f]{7,64}$/.test(info.commit)
            ? info.commit
            : null,
        channel: info?.channel || "unknown",
      };
    },
    computerName,
    osName,
    log,
  });

  let running = null;

  function start(request, { passphrase, retention } = {}) {
    if (running) return { started: false, busy: true, jobId: running.id };
    if (!jobs.readRequest(request.id)) jobs.writeRequest(request);
    const claim = jobs.claim(request.id);
    if (!claim.claimed) return { started: false, claimed: false, jobId: request.id };

    const controller = new AbortController();
    const job = {
      id: request.id,
      trigger: request.trigger,
      controller,
      progress: { phase: "starting" },
      paused: false,
      lastMovedAt: Date.now(),
    };
    running = job;
    const beat = setInterval(() => {
      try {
        jobs.writeProgress(job.id, { ...job.progress, paused: job.paused });
      } catch {}
    }, HEARTBEAT_MS);
    const poll = setInterval(() => {
      const busy = Boolean(isDictationBusy());
      if (!job.paused && !busy && Date.now() - job.lastMovedAt > STALL_MS && !job.stalled) {
        job.stalled = true;
        log("Backup stalled", { jobId: job.id, phase: job.progress.phase });
        controller.abort();
      }
      if (busy === job.paused) return;
      job.paused = busy;
      job.lastMovedAt = Date.now();
      if (busy) engine.pause();
      else engine.resume();
      broadcast("backup-progress", { jobId: job.id, ...job.progress, paused: busy });
    }, DICTATION_POLL_MS);

    log("Backup started", { jobId: job.id, trigger: request.trigger });
    job.done = engine
      .run(request, {
        passphrase,
        retention,
        signal: controller.signal,
        onProgress: (p) => {
          job.progress = p;
          job.lastMovedAt = Date.now();
          broadcast("backup-progress", { jobId: job.id, ...p, paused: job.paused });
        },
      })
      .then((receipt) => {
        broadcast("backup-finished", receipt);
        return receipt;
      })
      .finally(() => {
        clearInterval(beat);
        clearInterval(poll);
        running = null;
        // A request that arrived meanwhile got a busy receipt; nothing queued to pick up.
      });
    return { started: true, jobId: job.id };
  }

  /** A request file someone wrote (the CLI, the task), on a nudge or at startup. */
  async function handleRequest(id) {
    if (!isJobId(id) || running?.id === id || jobs.readReceipt(id)) return;
    if (jobs.readClaim(id)) {
      const req = jobs.readRequest(id);
      const found = req ? await findPublishedArchive(req.destination, id) : null;
      const receipt = jobs.reconcile(id, () =>
        found ? { archive: found.archive, size: found.size, omissions: found.omissions } : null
      );
      if (found && receipt?.reconciled) recordReconciled(found, req);
      return;
    }
    const req = jobs.readRequest(id);
    if (!req) {
      // Unreadable or invalid: settled, so it isn't picked up again forever.
      jobs.writeReceipt(id, {
        outcome: "failed",
        exitCode: 1,
        error: { code: "BACKUP_BAD_REQUEST", message: "The backup request couldn't be read" },
      });
      return;
    }
    if (req.categories.keys) {
      jobs.writeReceipt(id, {
        outcome: "failed",
        exitCode: 1,
        error: {
          code: "KEYS_PASSPHRASE_REQUIRED",
          message: "API keys are backed up only from Settings, with a passphrase",
        },
      });
      return;
    }
    if (running) {
      jobs.writeReceipt(id, {
        outcome: "busy",
        exitCode: 3,
        error: { code: "BACKUP_RUNNING", message: "Another backup is running" },
      });
      return;
    }
    if (req.trigger === "scheduled") {
      const schedule = readSchedule();
      const verdict =
        schedule.enabled && schedule.setId && schedule.destination
          ? isDue({ now: now(), schedule, publications: inventory.publications() })
          : { due: false, reason: "off" };
      if (!verdict.due) {
        jobs.writeReceipt(id, { outcome: "skipped", exitCode: 0, reason: verdict.reason });
        return;
      }
      const derived = nightlyRequest(id, schedule, "scheduled");
      jobs.writeRequest(derived);
      start(derived, { retention: retentionFor(schedule) });
      return;
    }
    start(req);
  }

  /** An archive the owner published before dying: recorded from its manifest. */
  function recordReconciled(found, req) {
    const m = found.manifest;
    try {
      const stat = fs.statSync(found.archive);
      inventory.recordPublication({
        jobId: m.jobId,
        setId: m.setId,
        trigger: m.trigger,
        destination: req.destination,
        file: path.basename(found.archive),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        snapshotAt: m.createdAt,
        categories: CATEGORIES.filter((c) => m.categories?.[c]),
        omissions: [...new Set((m.omissions ?? []).map((o) => o.reason))],
        degraded: isDegraded(m.omissions),
      });
    } catch {}
  }

  async function scanRequests() {
    for (const id of jobs.pendingRequestIds()) await handleRequest(id);
  }

  return {
    jobs,

    /** From Settings: the passphrase stays in memory for this job only. */
    startFromUi({ categories, destination, passphrase }) {
      const request = {
        id: newJobId(),
        trigger: "manual",
        setId: "manual",
        categories,
        destination,
      };
      try {
        jobs.writeRequest(request);
      } catch (error) {
        return {
          started: false,
          error: { code: error.code || "BACKUP_BAD_REQUEST", message: error.message },
        };
      }
      return start(request, { passphrase });
    },

    handleRequest,
    scanRequests,
    inventory,

    /** Run now from the Nightly card: the nightly set, with its retention, whatever the slot. */
    startNightlyNow() {
      const schedule = readSchedule();
      if (!schedule.setId || !schedule.destination) {
        return {
          started: false,
          error: { code: "BACKUP_SCHEDULE_NOT_SAVED", message: "Save the nightly backup first" },
        };
      }
      const request = nightlyRequest(newJobId(), schedule, "manual");
      try {
        jobs.writeRequest(request);
      } catch (error) {
        return {
          started: false,
          error: { code: error.code || "BACKUP_BAD_REQUEST", message: error.message },
        };
      }
      return start(request, { retention: retentionFor(schedule) });
    },

    cancel(jobId) {
      if (!running || (jobId && running.id !== jobId)) return { success: false };
      running.controller.abort();
      return { success: true };
    },

    isRunning: () => running !== null,
    whenIdle: () => running?.done ?? Promise.resolve(null),

    state() {
      return {
        running: running
          ? {
              jobId: running.id,
              trigger: running.trigger,
              ...running.progress,
              paused: running.paused,
            }
          : null,
        receipts: jobs.recentReceipts(5),
      };
    },
  };
}

module.exports = { createBackupService, findPublishedArchive };
