process.env.TZ = "America/Los_Angeles";

const test = require("node:test");
const assert = require("node:assert/strict");

const { planRetention } = require("../../../src/helpers/backup/retention");

const ALL = ["history", "logs", "recordings", "settings"];
const day = (n, h = 2) => new Date(2026, 11, n, h, 0); // December 2026, local
let seq = 0;
const rec = (date, over = {}) => {
  const jobId = over.jobId ?? `job_${String(++seq).padStart(4, "0")}`;
  return { jobId, file: `${jobId}.zip`, size: 1e9, snapshotAt: date.toISOString(), categories: ALL, degraded: false, ...over };
};
const policy = (over = {}) => ({ daily: 7, weekly: 4, monthly: 6, capBytes: null, ...over });
const now = day(31, 3);
const ids = (list) => list.map((r) => r.jobId).sort();

test("keeps the newest per day, ISO week and month (the union), like chat-archive", () => {
  // Nightly for 90 days, ending 2026-12-31.
  const records = [];
  for (let i = 0; i < 90; i++) records.push(rec(new Date(2026, 11, 31 - i, 2)));
  const plan = planRetention({ records, policy: policy(), justPublished: records[0].jobId, now });
  const kept = new Set(plan.keep);
  // 7 days + older weekly picks (Sundays' ISO weeks) + month picks, de-duplicated.
  for (let i = 0; i < 7; i++) assert.ok(kept.has(records[i].jobId));
  assert.ok(kept.has(records.find((r) => r.snapshotAt.startsWith("2026-11-30")).jobId), "newest of November");
  assert.ok(kept.size >= 10 && kept.size <= 17, `kept ${kept.size}`);
  assert.equal(plan.prune.length, 90 - kept.size);
  assert.ok(plan.prune.every((p) => p.reason === "count"));
});

test("two runs on one day keep only the newer for that day", () => {
  const early = rec(day(30, 2));
  const late = rec(day(30, 14));
  const plan = planRetention({ records: [early, late], policy: policy({ weekly: 0, monthly: 0, daily: 1 }), justPublished: late.jobId, now });
  assert.deepEqual(plan.keep, [late.jobId]);
  assert.deepEqual(ids(plan.prune), [early.jobId]);
});

test("the backup just published is never pruned, even by the cap", () => {
  const big = rec(day(31, 2), { size: 50e9 });
  const plan = planRetention({ records: [big, rec(day(30))], policy: policy({ capBytes: 10e9 }), justPublished: big.jobId, now });
  assert.ok(plan.keep.includes(big.jobId));
  assert.deepEqual(plan.warnings.map((w) => w.code), ["over-cap"]);
});

test("the cap removes the oldest unprotected backups first", () => {
  const records = [1, 2, 3, 4, 5, 6, 7].map((n) => rec(day(24 + n), { size: 2e9 }));
  const newest = records[records.length - 1];
  const plan = planRetention({ records, policy: policy({ capBytes: 9e9 }), justPublished: newest.jobId, now });
  assert.equal(plan.keep.length, 4);
  assert.deepEqual(
    plan.prune.map((p) => [p.jobId, p.reason]),
    records.slice(0, 3).map((r) => [r.jobId, "cap"])
  );
  assert.deepEqual(plan.warnings, []);
});

test("changing the categories never deletes the last backup that had the ones dropped", () => {
  // history+recordings for a while, then the schedule switches to history+settings.
  const withRecordings = [20, 21, 22].map((n) => rec(day(n), { categories: ["history", "recordings"] }));
  const withSettings = [23, 24, 25, 26, 27, 28, 29, 30, 31].map((n) => rec(day(n), { categories: ["history", "settings"] }));
  const records = [...withRecordings, ...withSettings];
  const justPublished = withSettings.at(-1).jobId;
  const plan = planRetention({ records, policy: policy({ daily: 2, weekly: 0, monthly: 0, capBytes: 3e9 }), justPublished, now });
  assert.ok(plan.protected.includes(withRecordings.at(-1).jobId), "last backup with recordings protected");
  assert.ok(plan.keep.includes(withRecordings.at(-1).jobId));
  assert.ok(plan.keep.includes(justPublished));
});

test("a backup whose categories are a subset of a newer one isn't protected", () => {
  const small = rec(day(20), { categories: ["history"] });
  const full = rec(day(31));
  const plan = planRetention({ records: [small, full], policy: policy({ daily: 1, weekly: 0, monthly: 0 }), justPublished: full.jobId, now });
  assert.deepEqual(ids(plan.prune), [small.jobId]);
});

test("a degraded backup goes once a newer complete one exists, and is never counted", () => {
  const degradedOld = rec(day(29), { degraded: true });
  const complete = rec(day(30));
  const degradedNew = rec(day(31), { degraded: true });
  const plan = planRetention({ records: [degradedOld, complete, degradedNew], policy: policy(), justPublished: complete.jobId, now });
  assert.deepEqual(plan.prune, [{ jobId: degradedOld.jobId, file: degradedOld.file, reason: "degraded" }]);
  assert.ok(plan.keep.includes(degradedNew.jobId), "newer than every complete one: kept");
});

test("a backup dated in the future is neither counted nor pruned", () => {
  const future = rec(new Date(2027, 5, 1));
  const records = [future, ...[25, 26, 27, 28, 29, 30, 31].map((n) => rec(day(n)))];
  const plan = planRetention({ records, policy: policy({ daily: 7, weekly: 0, monthly: 0, capBytes: 1e9 }), justPublished: records.at(-1).jobId, now });
  assert.ok(plan.keep.includes(future.jobId));
  assert.ok(!plan.prune.some((p) => p.jobId === future.jobId));
});

test("the plan doesn't depend on the order of its input", () => {
  const records = [5, 9, 12, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31].map((n) => rec(day(n)));
  const a = planRetention({ records, policy: policy({ daily: 3, weekly: 2, monthly: 1 }), justPublished: records.at(-1).jobId, now });
  const b = planRetention({ records: [...records].reverse(), policy: policy({ daily: 3, weekly: 2, monthly: 1 }), justPublished: records.at(-1).jobId, now });
  assert.deepEqual(ids(a.prune.map((p) => ({ jobId: p.jobId }))), ids(b.prune.map((p) => ({ jobId: p.jobId }))));
});
