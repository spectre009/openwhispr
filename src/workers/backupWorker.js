// The backup worker (Electron utilityProcess "openwhispr-backup"): writes and verifies one
// archive from the plan main sends, then exits. Started with an allowlisted environment (no
// secrets: API keys reach it only sealed inside keys.enc). Messages from main:
//   { type: "run", plan }  { type: "pause" }  { type: "resume" }  { type: "cancel" }
// Replies: { type: "progress", phase, done, total }, { type: "done", result },
//          { type: "error", error: { code, message } }.

const Database = require("better-sqlite3");
const { writeBackupArchive } = require("../helpers/backup/archiveWriter");

const PROGRESS_EVERY_MS = 250;
let paused = false;
let cancelled = false;
let started = false;
let wake = [];

const cancelledError = () =>
  Object.assign(new Error("The backup was cancelled"), { code: "BACKUP_CANCELLED" });
const send = (msg) => process.parentPort.postMessage(msg);
const flush = () => {
  const waiting = wake;
  wake = [];
  for (const resolve of waiting) resolve();
};

async function gate() {
  if (cancelled) throw cancelledError();
  while (paused && !cancelled) await new Promise((resolve) => wake.push(resolve));
  if (cancelled) throw cancelledError();
  // Yield, so pause and cancel arrive between chunks.
  await new Promise((resolve) => setImmediate(resolve));
}

async function run(plan) {
  let last = 0;
  let lastPhase = null;
  const onProgress = (p) => {
    const now = Date.now();
    if (p.phase === lastPhase && now - last < PROGRESS_EVERY_MS) return;
    last = now;
    lastPhase = p.phase;
    send({ type: "progress", ...p });
  };
  try {
    const result = await writeBackupArchive(plan, { Database, gate, onProgress });
    send({ type: "done", result });
  } catch (error) {
    send({
      type: "error",
      error: {
        code: cancelled ? "BACKUP_CANCELLED" : error?.code || "BACKUP_FAILED",
        message: error?.message ?? String(error),
      },
    });
  } finally {
    setImmediate(() => process.exit(0));
  }
}

process.parentPort.on("message", (event) => {
  const msg = event.data;
  switch (msg?.type) {
    case "run":
      if (!started) {
        started = true;
        run(msg.plan);
      }
      break;
    case "pause":
      paused = true;
      break;
    case "resume":
      paused = false;
      flush();
      break;
    case "cancel":
      cancelled = true;
      flush();
      break;
    default:
      break;
  }
});
