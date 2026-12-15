// `OpenWhispr.exe --backup export|scheduled [--job <id>] [--to <dir>] [--include a,b] [--max-wait-sec n]`
// The waiting half of a backup asked for from outside the app (the CLI, the nightly task). It
// never backs anything up itself: it writes a request file, then either nudges the running app
// (the single-instance lock is held: second-instance carries the job id in additionalData) or,
// when no app runs, starts a backup-only launch of OpenWhispr detached. Then it waits on the
// job's files: a claim within 2 minutes, the owner alive (pid and heartbeat), the receipt.
// Exit codes: jobs.js EXIT (0 ok, 2 omissions, 3 busy, 4 destination, 5 interrupted,
// 6 still running, 1 failed).
//
// `scheduled` is the nightly task's action, run at the scheduled time, at sign-in and at unlock.
// It decides first, without starting anything: the nightly off, or its last slot already covered,
// → exit 0; its folder unavailable → exit 4. Only a due slot becomes a request (the app then
// re-derives what to back up from its own settings), and the outcome is recorded as the slot's
// attempt, so a failure is retried an hour later rather than at every unlock.

const fs = require("fs");
const path = require("path");
const { createBackupJobs, newJobId, isJobId, EXIT } = require("./jobs");
const { createInventory } = require("./inventory");
const { scheduleFromEnv, isDue } = require("./schedule");

const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;
const POLL_MS = 1000;
const ALLOWED = ["history", "recordings", "settings", "logs"];
const DEFAULT_INCLUDE = ALLOWED;

/** The parsed `--backup` arguments, `{ error }` when they're wrong, or null without `--backup`. */
function parseBackupArgs(argv) {
  const at = argv.indexOf("--backup");
  if (at < 0) return null;
  const mode = argv[at + 1];
  if (mode !== "export" && mode !== "scheduled")
    return { error: "usage: --backup export|scheduled [options]" };
  const opts = { mode, job: null, to: null, include: DEFAULT_INCLUDE, maxWaitSec: null, set: null };
  for (let i = at + 2; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    const take = () => {
      i++;
      return value;
    };
    if (arg === "--job") opts.job = take();
    else if (arg === "--to") opts.to = take();
    else if (arg === "--include")
      opts.include = String(take() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (arg === "--max-wait-sec") opts.maxWaitSec = Number(take());
    else if (arg === "--set") opts.set = take();
  }
  if (opts.job && opts.job !== "auto" && !isJobId(opts.job))
    return { error: `bad --job: ${opts.job}` };
  if (opts.include.includes("keys"))
    return { error: "API keys are backed up only from Settings, with a passphrase" };
  const unknown = opts.include.filter((c) => !ALLOWED.includes(c));
  if (unknown.length || opts.include.length === 0)
    return { error: `--include takes ${ALLOWED.join(", ")}` };
  if (opts.include.includes("recordings") && !opts.include.includes("history")) {
    return { error: "--include recordings needs history (recordings belong to their dictations)" };
  }
  if (opts.maxWaitSec !== null && !(opts.maxWaitSec > 0)) return { error: "bad --max-wait-sec" };
  return opts;
}

function readEnv(userData) {
  try {
    return require("dotenv").parse(fs.readFileSync(path.join(userData, ".env")));
  } catch {
    return {};
  }
}

const readEnvDestination = (userData) => readEnv(userData).BACKUP_DESTINATION || null;

function isFolder(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function describeReceipt(r) {
  switch (r.outcome) {
    case "complete":
      return `Backup complete: ${r.archive} (${formatBytes(r.size)}, ${r.members} files)`;
    case "omissions":
      return `Backup complete, ${r.omissions} item(s) left out: ${r.archive} (${formatBytes(r.size)})`;
    case "busy":
      return "Another backup is running. Try again when it finishes.";
    case "skipped":
      return "Nothing to do: the nightly backup isn't due.";
    default:
      return `Backup ${r.outcome}: ${r.error?.message ?? r.error?.code ?? "unknown error"}`;
  }
}

/**
 * Run the waiting half. Resolves the exit code. `startSession()` starts OpenWhispr detached with
 * --backup-session. Everything is injected so tests can drive it.
 */
async function runBackupClient({
  app,
  opts,
  userData,
  startSession,
  out = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  isProcessAlive,
}) {
  if (opts.error) {
    err(opts.error);
    return EXIT.failed;
  }
  if (opts.mode === "scheduled") {
    return runScheduled({
      app,
      opts,
      userData,
      startSession,
      out,
      err,
      now,
      sleep,
      isProcessAlive,
    });
  }
  const destination = opts.to ? path.resolve(opts.to) : readEnvDestination(userData);
  if (!destination) {
    err("No backup folder: pass --to <folder>, or choose one in OpenWhispr's Settings > Backups.");
    return EXIT.destination;
  }
  const id = opts.job && opts.job !== "auto" ? opts.job : newJobId(now());
  const categories = Object.fromEntries(
    [...ALLOWED, "keys"].map((c) => [c, opts.include.includes(c)])
  );
  return requestAndWait({
    app,
    opts,
    userData,
    startSession,
    out,
    err,
    now,
    sleep,
    isProcessAlive,
    request: { id, trigger: "cli", setId: opts.set ?? "manual", categories, destination },
  });
}

async function runScheduled({
  app,
  opts,
  userData,
  startSession,
  out,
  err,
  now,
  sleep,
  isProcessAlive,
}) {
  const { schedule } = scheduleFromEnv(readEnv(userData));
  const inventory = createInventory({ root: path.join(userData, "backups") });
  if (!schedule.enabled || !schedule.setId) {
    out("The nightly backup is off.");
    return EXIT.complete;
  }
  const verdict = isDue({
    now: new Date(now()),
    schedule,
    publications: inventory.publications(),
    attempts: inventory.attempts(),
  });
  if (!verdict.due) {
    out(
      verdict.reason === "covered"
        ? `Already backed up for ${verdict.slot.toLocaleString()}.`
        : verdict.reason === "backoff"
          ? "The last attempt failed less than an hour ago; trying again later."
          : "No nightly backup is due yet."
    );
    return EXIT.complete;
  }
  const record = (exitCode) => {
    try {
      inventory.recordAttempt({
        setId: schedule.setId,
        slot: verdict.slot.toISOString(),
        at: new Date(now()).toISOString(),
        exitCode,
      });
    } catch {}
    return exitCode;
  };
  if (!schedule.destination || !isFolder(schedule.destination)) {
    err(`The backup folder isn't available: ${schedule.destination || "(none chosen)"}`);
    return record(EXIT.destination);
  }
  const id = opts.job && opts.job !== "auto" ? opts.job : newJobId(now());
  const code = await requestAndWait({
    app,
    opts,
    userData,
    startSession,
    out,
    err,
    now,
    sleep,
    isProcessAlive,
    request: {
      id,
      trigger: "scheduled",
      setId: schedule.setId,
      categories: Object.fromEntries(
        [...ALLOWED, "keys"].map((c) => [c, schedule.categories.includes(c)])
      ),
      destination: schedule.destination,
    },
  });
  return record(code);
}

async function requestAndWait({
  app,
  opts,
  userData,
  startSession,
  out,
  err,
  now,
  sleep,
  isProcessAlive,
  request,
}) {
  const jobs = createBackupJobs({ root: path.join(userData, "backups"), now, isProcessAlive });
  const { id, destination } = request;
  try {
    jobs.writeRequest(request);
  } catch (error) {
    err(error.message);
    return EXIT.failed;
  }
  out(`Backup ${id} to ${destination}`);

  if (app.requestSingleInstanceLock({ backupJob: id })) {
    // Nobody is running: start a backup-only OpenWhispr (it finds the request when it starts).
    app.releaseSingleInstanceLock();
    try {
      startSession();
    } catch (error) {
      err(`Couldn't start OpenWhispr: ${error.message}`);
      return EXIT.failed;
    }
    out("Starting OpenWhispr to run the backup...");
  } else {
    out("OpenWhispr is running; it's making the backup.");
  }

  const started = now();
  const deadline = opts.maxWaitSec ? started + opts.maxWaitSec * 1000 : null;
  let lastLine = "";
  for (;;) {
    const receipt = jobs.readReceipt(id);
    if (receipt) {
      (receipt.exitCode === EXIT.complete || receipt.exitCode === EXIT.omissions ? out : err)(
        describeReceipt(receipt)
      );
      return Number.isInteger(receipt.exitCode) ? receipt.exitCode : EXIT.failed;
    }
    if (jobs.readClaim(id)) {
      if (!jobs.ownerAlive(id)) {
        if (jobs.readReceipt(id)) continue;
        err("OpenWhispr stopped before the backup finished.");
        return EXIT.interrupted;
      }
      const p = jobs.readProgress(id);
      if (p) {
        const pct = p.total > 0 ? Math.floor(((p.done ?? 0) / p.total) * 20) * 5 : null;
        const line = `${p.paused ? "paused (dictating)" : p.phase}${pct !== null ? ` ${pct}%` : ""}`;
        if (line !== lastLine) {
          out(line);
          lastLine = line;
        }
      }
    } else if (now() - started > CLAIM_TIMEOUT_MS) {
      err("OpenWhispr didn't pick up the backup within 2 minutes.");
      return EXIT.failed;
    }
    if (deadline && now() > deadline) {
      out("Still running; OpenWhispr finishes it and records the outcome.");
      return EXIT.stillRunning;
    }
    await sleep(POLL_MS);
  }
}

module.exports = { parseBackupArgs, runBackupClient, describeReceipt, CLAIM_TIMEOUT_MS };
