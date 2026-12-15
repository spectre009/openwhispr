// Starts the backup worker (src/workers/backupWorker.js) for one plan. Its environment is an
// allowlist: process.env holds every decrypted API key, and the worker needs none of them.
// `done` settles only after the worker has exited, so the caller can delete its files.

const path = require("path");

const WORKER_SCRIPT = path.join(__dirname, "..", "..", "workers", "backupWorker.js");
const CANCEL_KILL_MS = 15_000;
const ENV_ALLOWLIST = [
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "LANG",
  "PATH",
  "Path",
];

function workerEnv(env = process.env) {
  const out = {};
  for (const name of ENV_ALLOWLIST) if (typeof env[name] === "string") out[name] = env[name];
  return out;
}

function startBackupWorker(
  plan,
  { onProgress = () => {}, utilityProcess, script = WORKER_SCRIPT, log = () => {} }
) {
  const child = utilityProcess.fork(script, [], {
    serviceName: "openwhispr-backup",
    stdio: "pipe",
    env: workerEnv(),
  });
  const forward = (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/))
      if (line) log("backup worker output", { line });
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);

  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  let outcome = null;
  child.on("message", (msg) => {
    if (msg?.type === "progress")
      onProgress({ phase: msg.phase, done: msg.done, total: msg.total });
    else if (msg?.type === "done" && !outcome) outcome = { result: msg.result };
    else if (msg?.type === "error" && !outcome) {
      outcome = {
        error: Object.assign(new Error(msg.error?.message ?? "backup failed"), {
          code: msg.error?.code,
        }),
      };
    }
  });
  child.once("spawn", () => child.postMessage({ type: "run", plan }));

  let killTimer = null;
  const done = exited.then((code) => {
    clearTimeout(killTimer);
    if (outcome?.result) return outcome.result;
    if (outcome?.error) throw outcome.error;
    throw Object.assign(new Error(`the backup worker stopped (exit ${code})`), {
      code: "BACKUP_WORKER_EXITED",
    });
  });

  return {
    done,
    pause: () => child.postMessage({ type: "pause" }),
    resume: () => child.postMessage({ type: "resume" }),
    cancel: () => {
      child.postMessage({ type: "cancel" });
      if (!killTimer) killTimer = setTimeout(() => child.kill(), CANCEL_KILL_MS);
    },
  };
}

module.exports = { startBackupWorker, workerEnv, WORKER_SCRIPT };
