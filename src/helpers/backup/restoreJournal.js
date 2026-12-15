// The restore transaction record (userData\restore-journal.json) and the renames it guards.
//
// Every rename is preceded and followed by a durable write of the record, so after a crash at
// any point the record says enough to put the profile back: for each item, whether an original
// existed, and how far it got (planned → original-moved → installed). Rollback treats anything at
// a target whose original was moved (or never existed) as not the original, removes it, and
// moves the original back. Undo is the same replace in the other direction.
//
// Phases: prepared → replacing → replaced → settings-written → committed → finished, or
// rolling-back → rolled-back. The file system is injected, so tests can crash it anywhere.

const nodeFs = require("fs");
const path = require("path");

const JOURNAL_VERSION = 1;
const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

class JournalError extends Error {
  constructor(message, code = "RESTORE_JOURNAL") {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * renameSync that waits out a sharing violation: on Windows a reader holding the target open for
 * a moment (antivirus, the indexer, anything watching the file) makes the rename fail with EPERM.
 * Synchronous, since the record is written from synchronous code.
 */
function renameSyncRetrying(fs, from, to, { retryMs = 5000, sleepSync = blockFor } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!RETRYABLE.has(error.code) || Date.now() - started >= retryMs) throw error;
      sleepSync(50);
    }
  }
}

function createJournalStore({
  fs = nodeFs,
  journalPath,
  sleep = defaultSleep,
  sleepSync = blockFor,
  retryMs = 5000,
}) {
  function write(state) {
    const tmp = `${journalPath}.tmp`;
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, JSON.stringify(state, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameSyncRetrying(fs, tmp, journalPath, { retryMs, sleepSync });
  }

  function read() {
    let text;
    try {
      text = fs.readFileSync(journalPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    let state;
    try {
      state = JSON.parse(text);
    } catch {
      throw new JournalError("the restore record is damaged", "RESTORE_JOURNAL_CORRUPT");
    }
    if (state?.version !== JOURNAL_VERSION || !Array.isArray(state.items) || !state.roots)
      throw new JournalError("the restore record is damaged", "RESTORE_JOURNAL_CORRUPT");
    return state;
  }

  function remove() {
    fs.rmSync(journalPath, { force: true });
    fs.rmSync(`${journalPath}.tmp`, { force: true });
  }

  const exists = (p) => fs.existsSync(p);

  // A sharing violation (antivirus, the indexer, a handle closing) clears within seconds; a
  // cross-volume rename never does and must not turn into copy-and-delete.
  async function rename(from, to) {
    const started = Date.now();
    for (;;) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (error) {
        if (error.code === "EXDEV")
          throw new JournalError(
            `${from} and ${to} are on different drives`,
            "RESTORE_CROSS_VOLUME"
          );
        if (!RETRYABLE.has(error.code) || Date.now() - started >= retryMs) throw error;
        await sleep(100);
      }
    }
  }

  async function removePath(p) {
    const started = Date.now();
    for (;;) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        return;
      } catch (error) {
        if (!RETRYABLE.has(error.code) || Date.now() - started >= retryMs) throw error;
        await sleep(100);
      }
    }
  }

  const resolveItem = (state, item) => ({
    target: path.join(state.roots.userData, item.target),
    original: path.join(state.roots.originals, item.target),
    source: item.source ? path.join(state.roots.staging, item.source) : null,
  });

  /** Move the originals aside and the staged items in, recording every step. */
  async function replaceItems(state, { onItem } = {}) {
    for (const item of state.items) {
      if (item.state === "installed") continue;
      const p = resolveItem(state, item);
      if (item.state === "planned") {
        if (typeof item.hadOriginal !== "boolean") {
          item.hadOriginal = exists(p.target);
          write(state);
        }
        if (item.hadOriginal && exists(p.target)) {
          fs.mkdirSync(path.dirname(p.original), { recursive: true });
          await rename(p.target, p.original);
        }
        item.state = "original-moved";
        write(state);
      }
      if (p.source && exists(p.source)) {
        fs.mkdirSync(path.dirname(p.target), { recursive: true });
        await rename(p.source, p.target);
      }
      item.state = "installed";
      write(state);
      onItem?.(item);
    }
  }

  /** Put every original back, newest step first. Idempotent. */
  async function rollbackItems(state) {
    for (const item of [...state.items].reverse()) {
      if (item.state === "rolled-back") continue;
      const p = resolveItem(state, item);
      if (item.state === "planned") {
        // Only the original may have moved (nothing is installed before original-moved).
        if (item.hadOriginal === true && !exists(p.target) && exists(p.original))
          await rename(p.original, p.target);
      } else {
        // Whatever is at the target now isn't the original. What was installed goes back where
        // it came from (for an Undo, that's the original data, so it must never be deleted);
        // anything created afterwards (SQLite's -wal and -shm by the checks) is removed. The
        // clearing is recorded before the original comes back, so a rerun never mistakes the
        // original for something to clear.
        if (item.rollback !== "cleared") {
          if (exists(p.target)) {
            if (p.source && !exists(p.source)) {
              fs.mkdirSync(path.dirname(p.source), { recursive: true });
              await rename(p.target, p.source);
            } else await removePath(p.target);
          }
          item.rollback = "cleared";
          write(state);
        }
        if (item.hadOriginal && exists(p.original)) {
          fs.mkdirSync(path.dirname(p.target), { recursive: true });
          await rename(p.original, p.target);
        }
      }
      item.state = "rolled-back";
      write(state);
    }
  }

  return { read, write, remove, rename, removePath, replaceItems, rollbackItems, exists };
}

/**
 * The items of an Undo: put a committed restore's originals back. The restored items (and
 * anything made since) go to `undoneRoot`; items that had no original are just moved there.
 */
function undoItems(restoreState) {
  return restoreState.items.map((item) => ({
    target: item.target,
    source: item.hadOriginal ? item.target : null,
    state: "planned",
  }));
}

module.exports = {
  createJournalStore,
  undoItems,
  renameSyncRetrying,
  JournalError,
  JOURNAL_VERSION,
};
