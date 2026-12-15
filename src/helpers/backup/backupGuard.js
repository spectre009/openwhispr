// While a backup runs, the recordings its database snapshot names must stay on disk until they're
// copied. Deletions that would remove them are refused before they change anything (code
// BACKUP_RUNNING), and the retention sweep waits for the job to end. In memory only: a crash
// holds nothing.
//
// Single deletes are refused only for rows the snapshot pinned (a dictation made during the
// backup can still be discarded); until the snapshot has named them, a single delete waits for
// it. Bulk deletes (Clear history, Clear all recordings, Reset app data) are refused for the
// whole job. Account deletion has already deleted the cloud account when it gets here, so it
// waits for the job instead (whenReleased).

const BACKUP_RUNNING = "BACKUP_RUNNING";
const MESSAGE = "A backup is running. Try again when it finishes.";
const PIN_WAIT_MS = 10_000;

class BackupGuard {
  constructor({ onDeferredError } = {}) {
    this._job = null;
    this._deferred = new Map();
    this._onDeferredError = onDeferredError ?? (() => {});
  }

  /** Hold the guard for `jobId`. Returns a release function (idempotent). */
  hold(jobId) {
    if (this._job) {
      throw Object.assign(new Error(`backup ${this._job.id} already holds the guard`), {
        code: BACKUP_RUNNING,
      });
    }
    let resolvePinned;
    const pinnedReady = new Promise((resolve) => {
      resolvePinned = resolve;
    });
    let resolveReleased;
    const released = new Promise((resolve) => {
      resolveReleased = resolve;
    });
    const job = { id: jobId, pinned: null, pinnedReady, resolvePinned, released, resolveReleased };
    this._job = job;
    return () => this._release(job);
  }

  /** Resolves when no job holds the guard (at once when none does). */
  async whenReleased() {
    while (this._job) await this._job.released;
  }

  /** The snapshot's pinned History ids (rows whose recordings the backup copies). */
  pin(ids) {
    if (!this._job) return;
    this._job.pinned = new Set([...ids].map(Number));
    this._job.resolvePinned();
  }

  isHeld() {
    return this._job !== null;
  }

  jobId() {
    return this._job?.id ?? null;
  }

  /** The reply an IPC handler returns instead of deleting. */
  refusal() {
    return { success: false, code: BACKUP_RUNNING, error: MESSAGE };
  }

  /** An Error for callers that throw (the CLI bridge). */
  error() {
    return Object.assign(new Error(MESSAGE), { code: BACKUP_RUNNING });
  }

  /** True while a bulk deletion must be refused. */
  refusesBulk() {
    return this.isHeld();
  }

  /**
   * Resolves true when deleting History row `id` (or its recording) must be refused: a job holds
   * the guard and its snapshot pinned the row, or hasn't named its rows within PIN_WAIT_MS.
   */
  async refusesTranscription(id) {
    const job = this._job;
    if (!job) return false;
    if (!job.pinned) {
      let timer;
      await Promise.race([
        job.pinnedReady,
        new Promise((resolve) => {
          timer = setTimeout(resolve, PIN_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    if (this._job !== job) return false;
    if (!job.pinned) return true;
    return job.pinned.has(Number(id));
  }

  /** Run `fn` now, or once the job ends when one holds the guard (one pending run per key). */
  runOrDefer(key, fn) {
    if (!this._job) {
      fn();
      return false;
    }
    this._deferred.set(key, fn);
    return true;
  }

  _release(job) {
    if (this._job !== job) return;
    this._job = null;
    job.resolvePinned();
    job.resolveReleased();
    const deferred = [...this._deferred.entries()];
    this._deferred.clear();
    if (deferred.length === 0) return;
    setImmediate(() => {
      for (const [key, fn] of deferred) {
        // A job that started meanwhile defers it again (a newer request for the key wins).
        if (this._job) {
          if (!this._deferred.has(key)) this._deferred.set(key, fn);
          continue;
        }
        try {
          fn();
        } catch (error) {
          this._onDeferredError(error);
        }
      }
    });
  }
}

const backupGuard = new BackupGuard({
  onDeferredError: (error) => {
    require("../debugLogger").error(
      "Deferred work after a backup failed",
      { error: error?.message },
      "backup"
    );
  },
});

module.exports = { BackupGuard, backupGuard, BACKUP_RUNNING };
