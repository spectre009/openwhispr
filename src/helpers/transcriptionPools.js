// Batch speech-to-text's connection pools (dictationTranscriptionRequest.js):
// each caller (live dictation, History) has a small set of session partitions,
// so a send that stalled or timed out can be replaced at once on a fresh pool
// while its own pool's connections are closed in the background.
//
// - A pool is ready (takes work), retired (takes no new work; closed once no
//   send of it is active) or closing (closeAllConnections in flight). A close
//   is never awaited by a send: its rejection is logged, never thrown, and the
//   pool is ready again once it ends. A send that started on a pool while it
//   was closing gets it closed again afterwards.
// - A send takes the current ready pool (the last one used, so the next
//   dictation reuses its warm connections); then the first other ready one;
//   then a partition not created yet, in order: `<base>`, `-b`, `-c`, and the
//   spares `-d`, `-e`, created only when the first three are all retired or
//   closing.
// - When none is ready: up to 2 s for a close to end, then the least recently
//   retired pool, closing or not. Never longer, and a cancel ends the wait.
//
// Logs: "Transcription connection pool retired" and "… closed" (debug: pool,
// active sends, close time), "… close failed" (warn: the error's message).

const POOL_SUFFIXES = Object.freeze(["", "-b", "-c", "-d", "-e"]);
const POOL_WAIT_MS = 2000;

/**
 * `getPool(partition)` returns `{ fetch(url, init), closeAllConnections() }`
 * (netRequestFetch.js's `netRequestPool` over the partition's session).
 */
function createTranscriptionPools({
  base,
  getPool,
  logger = null,
  waitMs = POOL_WAIT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
}) {
  const names = POOL_SUFFIXES.map((suffix) => `${base}${suffix}`);
  const slots = new Map();
  const waiters = new Set();
  let current = names[0];

  const log = (level, message, meta) => {
    try {
      logger?.[level]?.(message, meta, "transcription");
    } catch {
      // Logging never costs a dictation.
    }
  };

  function open(name) {
    let slot = slots.get(name);
    if (!slot) {
      slot = { name, pool: getPool(name), state: "ready", active: 0, retiredAt: 0, again: false };
      slots.set(name, slot);
    }
    return slot;
  }

  function readySlot() {
    const preferred = slots.get(current);
    if (!preferred || preferred.state === "ready") return open(current);
    const ready = names.find((name) => slots.get(name)?.state === "ready");
    if (ready) return slots.get(ready);
    const unopened = names.find((name) => !slots.has(name));
    return unopened ? open(unopened) : null;
  }

  function leastRecentlyRetired() {
    let oldest = null;
    for (const slot of slots.values()) {
      if (!oldest || slot.retiredAt < oldest.retiredAt) oldest = slot;
    }
    return oldest;
  }

  function wake() {
    for (const waiter of [...waiters]) waiter();
  }

  function closeIfIdle(slot) {
    if (slot.state !== "retired" || slot.active > 0) return;
    slot.state = "closing";
    const startedAt = now();
    let closing;
    try {
      closing = Promise.resolve(slot.pool.closeAllConnections());
    } catch (error) {
      closing = Promise.reject(error);
    }
    closing
      .then(
        () =>
          log("debug", "Transcription connection pool closed", {
            pool: slot.name,
            closeMs: Math.round(now() - startedAt),
          }),
        (error) =>
          log("warn", "Transcription connection pool close failed", {
            pool: slot.name,
            error: error?.message ?? null,
          })
      )
      .then(() => {
        if (slot.again) {
          slot.again = false;
          slot.state = "retired";
          slot.retiredAt = now();
          closeIfIdle(slot);
        } else {
          slot.state = "ready";
        }
        wake();
      });
  }

  function retire(slot) {
    if (slot.state === "ready") {
      slot.state = "retired";
      slot.retiredAt = now();
      log("debug", "Transcription connection pool retired", {
        pool: slot.name,
        activeSends: slot.active,
      });
    } else if (slot.state === "closing") {
      slot.again = true;
    }
    closeIfIdle(slot);
  }

  function lease(slot) {
    current = slot.name;
    slot.active += 1;
    let released = false;
    return {
      name: slot.name,
      fetch: (url, init) => slot.pool.fetch(url, { ...init, useSessionCookies: false }),
      /** The send is over (any outcome). */
      release() {
        if (released) return;
        released = true;
        slot.active -= 1;
        closeIfIdle(slot);
      },
      /** Its connections are suspect: no new work, closed once idle. */
      retire: () => retire(slot),
    };
  }

  function waitForReady(signal) {
    return new Promise((resolve) => {
      let timer = null;
      const done = (slot) => {
        if (timer !== null) clearTimer(timer);
        waiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve(slot);
      };
      const check = () => {
        const slot = readySlot();
        if (slot) done(slot);
      };
      const onAbort = () => done(null);
      waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimer(() => done(null), waitMs);
    });
  }

  /** A pool for one send, or null when `signal` is aborted first. */
  async function acquire({ signal = null } = {}) {
    if (signal?.aborted) return null;
    let slot = readySlot();
    if (!slot) {
      slot = await waitForReady(signal);
      if (signal?.aborted) return null;
      slot ??= leastRecentlyRetired();
    }
    return lease(slot);
  }

  return {
    acquire,
    /** Each partition's state (tests). */
    states: () => Object.fromEntries([...slots.values()].map((slot) => [slot.name, slot.state])),
  };
}

/**
 * One fetch as a pool set (tests and callers without partitions): every send
 * goes out on it; a retirement calls `resetPool()` once it's idle, never
 * awaited.
 */
function fixedTranscriptionPool({ fetch, resetPool = async () => {}, logger = null }) {
  let active = 0;
  let retired = false;
  const reset = () => {
    retired = false;
    const failed = (error) => {
      try {
        logger?.warn?.(
          "Transcription connection pool close failed",
          { pool: null, error: error?.message ?? null },
          "transcription"
        );
      } catch {
        // Logging never costs a dictation.
      }
    };
    try {
      Promise.resolve(resetPool()).catch(failed);
    } catch (error) {
      failed(error);
    }
  };
  return {
    async acquire({ signal = null } = {}) {
      if (signal?.aborted) return null;
      active += 1;
      let released = false;
      return {
        name: null,
        fetch,
        release() {
          if (released) return;
          released = true;
          active -= 1;
          if (retired && active === 0) reset();
        },
        retire() {
          retired = true;
          if (active === 0) reset();
        },
      };
    },
  };
}

module.exports = {
  POOL_SUFFIXES,
  POOL_WAIT_MS,
  createTranscriptionPools,
  fixedTranscriptionPool,
};
