// Settings › Data › Backups in main: runs one backup at a time, whoever asks (the UI, or a
// request file the CLI or the nightly task wrote and nudged the app about). While a job runs it
// rewrites the job's progress file every second (the waiter's heartbeat), pauses the worker
// while a dictation records or processes, and broadcasts backup-progress / backup-finished.

const fs = require("fs");
const path = require("path");
const { createBackupJobs, newJobId, isJobId } = require("./jobs");
const { createBackupEngine } = require("./engine");
const { startBackupWorker } = require("./backupWorkerClient");
const { ZipReader } = require("./zip64");
const { ARCHIVE_NAME_PATTERN, MANIFEST_NAME } = require("./manifest");

const HEARTBEAT_MS = 1000;
const DICTATION_POLL_MS = 500;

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
  } = deps;

  const jobs = createBackupJobs({ root: path.join(userData, "backups") });
  const engine = createBackupEngine({
    jobs,
    guard,
    getDatabase,
    Database,
    userData,
    audioDir,
    logsDir,
    skillsDir,
    readEnvFile: () => {
      try {
        return require("dotenv").parse(fs.readFileSync(envFile));
      } catch {
        return {};
      }
    },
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

  function start(request, { passphrase } = {}) {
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
    };
    running = job;
    const beat = setInterval(() => {
      try {
        jobs.writeProgress(job.id, { ...job.progress, paused: job.paused });
      } catch {}
    }, HEARTBEAT_MS);
    const poll = setInterval(() => {
      const busy = Boolean(isDictationBusy());
      if (busy === job.paused) return;
      job.paused = busy;
      if (busy) engine.pause();
      else engine.resume();
      broadcast("backup-progress", { jobId: job.id, ...job.progress, paused: busy });
    }, DICTATION_POLL_MS);

    log("Backup started", { jobId: job.id, trigger: request.trigger });
    job.done = engine
      .run(request, {
        passphrase,
        signal: controller.signal,
        onProgress: (p) => {
          job.progress = p;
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
      const published = req ? await findPublishedArchive(req.destination, id) : null;
      jobs.reconcile(id, () => published);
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
    start(req);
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
