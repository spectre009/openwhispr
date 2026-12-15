// The files a backup job leaves under <userData>\backups, the only channel between the app that
// runs a job and whoever asked for it (the UI, the CLI, the nightly task):
//   requests\<id>.json  what to back up (never a passphrase), written by whoever asks
//   claims\<id>.json    the instance running it: { pid, startedAt }, created exclusively
//   progress\<id>.json  rewritten about once a second while it runs (also the owner's heartbeat)
//   receipts\<id>.json  the outcome, written once by the owner
// Writes are atomic (a temporary file, then a rename), so a reader never sees half a file.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { CATEGORIES, TRIGGERS } = require("./manifest");

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const HEARTBEAT_STALE_MS = 30_000;
const MAX_FILE_BYTES = 256 * 1024;
const KEEP_RECEIPTS = 100;

// Exit codes of `OpenWhispr.exe --backup` and `openwhispr-data export`.
const EXIT = Object.freeze({
  complete: 0,
  failed: 1,
  omissions: 2,
  busy: 3,
  destination: 4,
  interrupted: 5,
  stillRunning: 6,
  cancelled: 1,
});

function newJobId(now = Date.now()) {
  return `job_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function isJobId(id) {
  return typeof id === "string" && ID_PATTERN.test(id);
}

function writeAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function readJson(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      if (size > MAX_FILE_BYTES) return null;
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 0);
      const value = JSON.parse(buf.toString("utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Checks a request's fields (from a file anyone in the profile could have written). */
function validateRequest(req) {
  if (!req || typeof req !== "object") return "not an object";
  if (!isJobId(req.id)) return "id";
  if (!TRIGGERS.includes(req.trigger)) return "trigger";
  if (!req.categories || typeof req.categories !== "object") return "categories";
  for (const c of CATEGORIES) if (typeof req.categories[c] !== "boolean") return `categories.${c}`;
  if (req.categories.recordings && !req.categories.history) return "recordings without history";
  if (!CATEGORIES.some((c) => req.categories[c])) return "nothing to back up";
  if (
    typeof req.destination !== "string" ||
    req.destination.length === 0 ||
    req.destination.length > 1000
  ) {
    return "destination";
  }
  if (!path.isAbsolute(req.destination)) return "destination must be absolute";
  if (req.setId !== undefined && !/^(manual|[a-z0-9][a-z0-9-]{0,63})$/.test(req.setId))
    return "setId";
  return null;
}

function createBackupJobs({
  root,
  now = () => Date.now(),
  isProcessAlive = defaultIsProcessAlive,
} = {}) {
  const dirs = {
    requests: path.join(root, "requests"),
    claims: path.join(root, "claims"),
    progress: path.join(root, "progress"),
    receipts: path.join(root, "receipts"),
  };
  const ensure = () => {
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  };
  const fileFor = (kind, id) => {
    if (!isJobId(id)) throw Object.assign(new Error("bad job id"), { code: "BACKUP_BAD_JOB" });
    return path.join(dirs[kind], `${id}.json`);
  };

  return {
    root,
    dirs,

    /** Write a request. Refuses invalid ones; never carries a passphrase. */
    writeRequest(req) {
      const problem = validateRequest(req);
      if (problem)
        throw Object.assign(new Error(`invalid backup request: ${problem}`), {
          code: "BACKUP_BAD_REQUEST",
        });
      ensure();
      const clean = {
        id: req.id,
        trigger: req.trigger,
        setId: req.setId ?? "manual",
        categories: Object.fromEntries(CATEGORIES.map((c) => [c, req.categories[c]])),
        destination: req.destination,
        requestedAt: new Date(now()).toISOString(),
      };
      writeAtomic(fileFor("requests", req.id), clean);
      return clean;
    },

    /** A request read back and checked, or null. */
    readRequest(id) {
      const req = readJson(fileFor("requests", id));
      return req && !validateRequest(req) ? req : null;
    },

    /** Ids of requests that have no receipt yet, oldest first. */
    pendingRequestIds() {
      let names;
      try {
        names = fs.readdirSync(dirs.requests);
      } catch {
        return [];
      }
      return names
        .filter((n) => n.endsWith(".json") && isJobId(n.slice(0, -5)))
        .map((n) => n.slice(0, -5))
        .filter((id) => !fs.existsSync(fileFor("receipts", id)))
        .map((id) => ({ id, mtime: safeMtime(fileFor("requests", id)) }))
        .sort((a, b) => a.mtime - b.mtime)
        .map((x) => x.id);
    },

    /**
     * Claim a job for this process. Resolves `{ claimed: true }`, or `{ claimed: false, owner }`
     * when another live instance holds it. A claim whose owner is gone is left for reconcile().
     */
    claim(
      id,
      owner = { pid: process.pid, startedAt: Math.round(now() - process.uptime() * 1000) }
    ) {
      ensure();
      const file = fileFor("claims", id);
      try {
        fs.writeFileSync(
          file,
          JSON.stringify({
            pid: owner.pid,
            startedAt: owner.startedAt,
            claimedAt: new Date(now()).toISOString(),
          }),
          {
            flag: "wx",
            mode: 0o600,
          }
        );
        this.writeProgress(id, { phase: "starting" });
        return { claimed: true };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        return { claimed: false, owner: readJson(file) };
      }
    },

    readClaim(id) {
      return readJson(fileFor("claims", id));
    },

    /** Whether the claim's owner is still working: its process exists and its heartbeat is fresh. */
    ownerAlive(id) {
      const claim = this.readClaim(id);
      if (!claim || !Number.isSafeInteger(claim.pid)) return false;
      if (!isProcessAlive(claim.pid)) return false;
      const beat = Math.max(safeMtime(fileFor("progress", id)), safeMtime(fileFor("claims", id)));
      return now() - beat < HEARTBEAT_STALE_MS;
    },

    writeProgress(id, progress) {
      ensure();
      writeAtomic(fileFor("progress", id), { ...progress, at: new Date(now()).toISOString() });
    },

    readProgress(id) {
      return readJson(fileFor("progress", id));
    },

    /**
     * The terminal outcome, written once (a second write keeps the first). The request's trigger
     * and set id and the claim's time are copied in, since both files go once it's written.
     */
    writeReceipt(id, receipt) {
      ensure();
      const file = fileFor("receipts", id);
      const existing = readJson(file);
      if (existing) return existing;
      const request = readJson(fileFor("requests", id));
      const claim = readJson(fileFor("claims", id));
      const value = {
        id,
        ...(TRIGGERS.includes(request?.trigger) ? { trigger: request.trigger } : {}),
        ...(typeof request?.setId === "string" ? { setId: request.setId } : {}),
        ...(typeof claim?.claimedAt === "string" ? { startedAt: claim.claimedAt } : {}),
        ...receipt,
        finishedAt: new Date(now()).toISOString(),
      };
      writeAtomic(file, value);
      for (const kind of ["claims", "progress", "requests"])
        fs.rmSync(fileFor(kind, id), { force: true });
      this.pruneReceipts();
      return value;
    },

    readReceipt(id) {
      return readJson(fileFor("receipts", id));
    },

    /** The latest receipts, newest first. */
    recentReceipts(limit = 10) {
      let names;
      try {
        names = fs
          .readdirSync(dirs.receipts)
          .filter((n) => n.endsWith(".json") && isJobId(n.slice(0, -5)));
      } catch {
        return [];
      }
      return names
        .map((n) => readJson(path.join(dirs.receipts, n)))
        .filter(Boolean)
        .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)))
        .slice(0, limit);
    },

    pruneReceipts() {
      let names;
      try {
        names = fs.readdirSync(dirs.receipts).filter((n) => n.endsWith(".json"));
      } catch {
        return;
      }
      if (names.length <= KEEP_RECEIPTS) return;
      const byAge = names
        .map((n) => ({ n, t: safeMtime(path.join(dirs.receipts, n)) }))
        .sort((a, b) => a.t - b.t);
      for (const { n } of byAge.slice(0, byAge.length - KEEP_RECEIPTS)) {
        fs.rmSync(path.join(dirs.receipts, n), { force: true });
      }
    },

    /**
     * Settle a job whose claim's owner is gone: if an archive with its id was published, the
     * receipt is written from it (the owner died between the rename and the receipt), complete or
     * with omissions as its manifest says; otherwise the job was interrupted.
     * `findPublished(id)` returns `{ archive, size, omissions }` or null.
     */
    reconcile(id, findPublished) {
      if (this.readReceipt(id)) return this.readReceipt(id);
      if (!this.readClaim(id) || this.ownerAlive(id)) return null;
      const published = findPublished?.(id);
      if (published) {
        const omitted = Number.isSafeInteger(published.omissions) && published.omissions > 0;
        return this.writeReceipt(id, {
          outcome: omitted ? "omissions" : "complete",
          exitCode: omitted ? EXIT.omissions : EXIT.complete,
          reconciled: true,
          ...published,
        });
      }
      return this.writeReceipt(id, {
        outcome: "interrupted",
        exitCode: EXIT.interrupted,
        error: {
          code: "BACKUP_INTERRUPTED",
          message: "OpenWhispr stopped before the backup finished",
        },
      });
    },
  };
}

function safeMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function defaultIsProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

module.exports = { createBackupJobs, newJobId, isJobId, validateRequest, EXIT, HEARTBEAT_STALE_MS };
