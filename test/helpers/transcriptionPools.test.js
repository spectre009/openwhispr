const test = require("node:test");
const assert = require("node:assert/strict");

const {
  POOL_WAIT_MS,
  createTranscriptionPools,
  fixedTranscriptionPool,
} = require("../../src/helpers/transcriptionPools.js");
const { fakeClock, settle } = require("./harness/fakeClock.js");

// Batch speech-to-text's pools: a retired pool takes no new work and closes
// only once its sends are over; a close is never awaited and a hanging one
// never blocks a send; a pool is ready again once its close ends; with none
// ready, a short wait, then the least recently retired one. Names only.

function poolsWith({ waitMs = POOL_WAIT_MS } = {}) {
  const clock = fakeClock();
  const closes = [];
  const opened = [];
  const logs = [];
  const log = (level) => (message, meta) => logs.push({ level, message, meta });
  const pools = createTranscriptionPools({
    base: "ow-test",
    getPool: (name) => {
      opened.push(name);
      return {
        name,
        fetch: async (_url, init) => ({ name, init }),
        closeAllConnections: () =>
          new Promise((resolve, reject) => closes.push({ name, resolve, reject })),
      };
    },
    logger: { debug: log("debug"), warn: log("warn") },
    waitMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
  });
  return { pools, clock, closes, opened, logs };
}

test("one pool until it's retired; a retired pool takes no new work", async () => {
  const { pools, opened } = poolsWith();
  const a = await pools.acquire();
  a.release();
  const b = await pools.acquire();
  assert.equal(b.name, "ow-test", "the current pool again, warm");
  b.release();
  assert.deepEqual(opened, ["ow-test"], "spares are created only when needed");

  const c = await pools.acquire();
  c.retire();
  c.release();
  const d = await pools.acquire();
  assert.equal(d.name, "ow-test-b");
  const e = await pools.acquire();
  assert.equal(e.name, "ow-test-b", "the next send uses the current ready pool");
  // A lease's fetch never sends the session's cookies.
  assert.equal((await e.fetch("https://x", { method: "POST" })).init.useSessionCookies, false);
});

test("a retired pool closes only once every send on it is over", async () => {
  const { pools, closes, logs } = poolsWith();
  const first = await pools.acquire();
  const second = await pools.acquire();
  assert.equal(second.name, first.name);
  first.retire();
  first.release();
  assert.deepEqual(closes, [], "another send is still on it");
  assert.equal(pools.states()["ow-test"], "retired");
  second.release();
  second.release();
  assert.deepEqual(
    closes.map((close) => close.name),
    ["ow-test"]
  );
  assert.equal(pools.states()["ow-test"], "closing");
  assert.deepEqual(
    logs.map((entry) => [entry.level, entry.message, entry.meta.pool]),
    [["debug", "Transcription connection pool retired", "ow-test"]]
  );
});

test("a hanging close never blocks a send, and the pool comes back once it ends", async () => {
  const { pools, closes, logs } = poolsWith();
  const stalled = await pools.acquire();
  stalled.retire();
  stalled.release();
  const replacement = await pools.acquire();
  assert.equal(replacement.name, "ow-test-b", "at once, while ow-test still closes");
  replacement.retire();
  replacement.release();
  assert.equal((await pools.acquire()).name, "ow-test-c");

  closes[0].resolve();
  await settle();
  assert.equal(pools.states()["ow-test"], "ready");
  assert.ok(logs.some((entry) => entry.message === "Transcription connection pool closed"));
  const next = await pools.acquire();
  assert.equal(next.name, "ow-test-c", "the current one while it's ready");
  next.retire();
  next.release();
  assert.equal((await pools.acquire()).name, "ow-test", "a closed pool before a new spare");
});

test("a failed close is logged, never thrown, and the pool is ready again", async () => {
  const { pools, closes, logs } = poolsWith();
  const lease = await pools.acquire();
  lease.retire();
  lease.release();
  closes[0].reject(new Error("net::ERR_FAILED"));
  await settle();
  assert.equal(pools.states()["ow-test"], "ready");
  const failed = logs.find(
    (entry) => entry.message === "Transcription connection pool close failed"
  );
  assert.deepEqual([failed.level, failed.meta.error], ["warn", "net::ERR_FAILED"]);
});

test("with no pool ready: up to 2 s for a close, then the least recently retired one", async () => {
  const { pools, clock, closes } = poolsWith();
  // Every partition, spares included, retired with a close that hangs.
  for (let i = 0; i < 5; i++) {
    const lease = await pools.acquire();
    lease.retire();
    lease.release();
    await clock.advance(1_000);
  }
  assert.deepEqual(Object.values(pools.states()), Array(5).fill("closing"));

  let got = null;
  const waiting = pools.acquire().then((lease) => (got = lease));
  await clock.advance(POOL_WAIT_MS - 1);
  assert.equal(got, null, "it waits a moment for a close");
  await clock.advance(1);
  await waiting;
  assert.equal(got.name, "ow-test", "then the least recently retired, never longer");

  // A send that ran on a closing pool has it closed again once that close ends.
  got.retire();
  got.release();
  closes[0].resolve();
  await settle();
  assert.equal(pools.states()["ow-test"], "closing");
  assert.deepEqual(
    closes.map((close) => close.name),
    ["ow-test", "ow-test-b", "ow-test-c", "ow-test-d", "ow-test-e", "ow-test"]
  );

  // A close that ends during the wait hands its pool over at once.
  const early = pools.acquire();
  await clock.advance(500);
  closes[1].resolve();
  await settle();
  assert.equal((await early).name, "ow-test-b");
});

test("a cancel ends the wait for a pool", async () => {
  const { pools, clock } = poolsWith();
  for (let i = 0; i < 5; i++) {
    const lease = await pools.acquire();
    lease.retire();
    lease.release();
  }
  const cancel = new AbortController();
  const waiting = pools.acquire({ signal: cancel.signal });
  await clock.advance(100);
  cancel.abort();
  assert.equal(await waiting, null);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await pools.acquire({ signal: aborted.signal }), null);
});

test("a fixed pool resets on retirement once idle, never awaited", async () => {
  let resets = 0;
  const pool = fixedTranscriptionPool({
    fetch: async () => "answer",
    resetPool: () => {
      resets += 1;
      return new Promise(() => {});
    },
  });
  const a = await pool.acquire();
  const b = await pool.acquire();
  a.retire();
  a.release();
  assert.equal(resets, 0, "a send is still on it");
  b.release();
  assert.equal(resets, 1);
  assert.equal(await (await pool.acquire()).fetch(), "answer", "never blocked by the reset");
});
