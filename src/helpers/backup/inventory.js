// The publication inventory: what this install has published, and the nightly task's attempts.
// Retention deletes only archives recorded here (a file name or a set id found in a folder proves
// nothing: a copied archive or a reused set id must never be deleted), and the due check, the run
// history and the missed-backup alert read it instead of the receipts, which are capped at 100.
//
//   userData\backups\published.json  written by the app that ran the job (one writer at a time:
//                                    the backup service runs one job at a time)
//   userData\backups\attempts.json   written by the task's client (the task never overlaps itself)
//
// Never backed up or restored: it describes this install's own archives.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VERSION = 1;
const KEEP_OTHER_SETS = 500;
const KEEP_ATTEMPTS = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

// Omissions a retry could fix: a backup with one is degraded, never counted by retention. The
// others recur because of the data itself (a recording whose file is gone, an oversized log), so a
// backup that has them is still the best this profile can give.
const DEGRADING_REASONS = new Set([
  "settings-unavailable",
  "unreadable",
  "changed-while-copied",
  "skill-unreadable",
]);

function isDegraded(omissions) {
  return (omissions ?? []).some((o) => DEGRADING_REASONS.has(o.reason));
}

function readList(file, key) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_FILE_BYTES) return [];
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value?.version === VERSION && Array.isArray(value[key]) ? value[key] : [];
  } catch {
    return [];
  }
}

function writeList(file, key, list) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, [key]: list }), { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

const isRecord = (p) =>
  p &&
  typeof p.jobId === "string" &&
  typeof p.setId === "string" &&
  typeof p.destination === "string" &&
  typeof p.file === "string" &&
  !p.file.includes("/") &&
  !p.file.includes("\\") &&
  Number.isSafeInteger(p.size) &&
  typeof p.snapshotAt === "string" &&
  Array.isArray(p.categories);

function createInventory({ root }) {
  const publishedFile = path.join(root, "published.json");
  const attemptsFile = path.join(root, "attempts.json");

  const publications = () => readList(publishedFile, "publications").filter(isRecord);

  return {
    publishedFile,
    attemptsFile,
    publications,

    /**
     * Record an archive this install published. `pub`: { jobId, setId, trigger, destination,
     * file (name only), size, mtimeMs, snapshotAt, categories, omissions (reasons), degraded }.
     */
    recordPublication(pub) {
      const list = publications().filter((p) => p.jobId !== pub.jobId);
      list.push(pub);
      // Every record of a nightly set stays until retention deletes its file; others are capped.
      const others = list
        .filter((p) => !p.setId.startsWith("nightly-"))
        .sort((a, b) => Date.parse(b.snapshotAt) - Date.parse(a.snapshotAt));
      const drop = new Set(others.slice(KEEP_OTHER_SETS).map((p) => p.jobId));
      writeList(
        publishedFile,
        "publications",
        list.filter((p) => !drop.has(p.jobId))
      );
    },

    /** Drop records (after retention deleted their files). */
    forget(jobIds) {
      const gone = new Set(jobIds);
      if (gone.size === 0) return;
      writeList(
        publishedFile,
        "publications",
        publications().filter((p) => !gone.has(p.jobId))
      );
    },

    attempts() {
      return readList(attemptsFile, "attempts").filter(
        (a) => a && typeof a.slot === "string" && typeof a.at === "string"
      );
    },

    /** The task's outcome for a slot: { setId, slot, at, exitCode }. */
    recordAttempt(attempt) {
      const list = [...this.attempts(), attempt].slice(-KEEP_ATTEMPTS);
      writeList(attemptsFile, "attempts", list);
    },
  };
}

module.exports = { createInventory, isDegraded, DEGRADING_REASONS };
