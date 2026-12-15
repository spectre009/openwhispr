const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createBackupJobs, newJobId, isJobId, validateRequest, EXIT } = require("../../../src/helpers/backup/jobs");

function setup(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-jobs-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return createBackupJobs({ root, ...opts });
}

const request = (overrides = {}) => ({
  id: newJobId(),
  trigger: "cli",
  categories: { history: true, recordings: true, settings: true, logs: false, keys: false },
  destination: path.resolve(os.tmpdir()),
  ...overrides,
});

test("job ids are unique and well-formed", () => {
  const ids = new Set(Array.from({ length: 200 }, () => newJobId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.ok(isJobId(id), id);
  assert.equal(isJobId("../x"), false);
});

test("requests are validated and written without extra fields", (t) => {
  const jobs = setup(t);
  assert.equal(validateRequest(request()), null);
  assert.match(validateRequest(request({ destination: "relative\\dir" })), /absolute/);
  assert.match(validateRequest(request({ trigger: "evil" })), /trigger/);
  assert.match(
    validateRequest(request({ categories: { history: false, recordings: true, settings: false, logs: false, keys: false } })),
    /recordings without history/
  );
  assert.throws(() => jobs.writeRequest(request({ id: "x" })), (e) => e.code === "BACKUP_BAD_REQUEST");

  const req = request({ passphrase: "never written" });
  jobs.writeRequest(req);
  const text = fs.readFileSync(path.join(jobs.dirs.requests, `${req.id}.json`), "utf8");
  assert.ok(!text.includes("never written"));
  assert.deepEqual(jobs.readRequest(req.id).categories, req.categories);
  assert.deepEqual(jobs.pendingRequestIds(), [req.id]);
});

test("a claim is exclusive, and its owner stays alive only while its heartbeat is fresh", (t) => {
  let clock = 1_000_000;
  const alive = new Set([111]);
  const jobs = setup(t, { now: () => clock, isProcessAlive: (pid) => alive.has(pid) });
  const req = request();
  jobs.writeRequest(req);
  assert.deepEqual(jobs.claim(req.id, { pid: 111, startedAt: 5 }), { claimed: true });
  const second = jobs.claim(req.id, { pid: 222, startedAt: 6 });
  assert.equal(second.claimed, false);
  assert.equal(second.owner.pid, 111);

  // Real file times decide the heartbeat; move the clock relative to them.
  clock = Date.now();
  assert.equal(jobs.ownerAlive(req.id), true);
  clock = Date.now() + 31_000;
  assert.equal(jobs.ownerAlive(req.id), false, "heartbeat stale");
  clock = Date.now();
  alive.clear();
  assert.equal(jobs.ownerAlive(req.id), false, "process gone");
});

test("a receipt is written once and clears the job's other files", (t) => {
  const jobs = setup(t);
  const req = request();
  jobs.writeRequest(req);
  jobs.claim(req.id);
  jobs.writeProgress(req.id, { phase: "writing", done: 1, total: 2 });
  const first = jobs.writeReceipt(req.id, { outcome: "complete", exitCode: EXIT.complete, archive: "a.zip" });
  const again = jobs.writeReceipt(req.id, { outcome: "failed", exitCode: EXIT.failed });
  assert.equal(again.outcome, "complete");
  assert.equal(first.id, req.id);
  for (const kind of ["requests", "claims", "progress"]) {
    assert.equal(fs.existsSync(path.join(jobs.dirs[kind], `${req.id}.json`)), false, kind);
  }
  assert.deepEqual(jobs.pendingRequestIds(), []);
  assert.equal(jobs.recentReceipts(5)[0].id, req.id);
});

test("reconcile settles a dead owner's job from what it published, else as interrupted", (t) => {
  const jobs = setup(t, { isProcessAlive: () => false });
  const published = request();
  jobs.writeRequest(published);
  jobs.claim(published.id, { pid: 1, startedAt: 1 });
  const a = jobs.reconcile(published.id, () => ({ archive: "C:\\b\\x.zip", size: 10 }));
  assert.equal(a.outcome, "complete");
  assert.equal(a.reconciled, true);

  const lost = request();
  jobs.writeRequest(lost);
  jobs.claim(lost.id, { pid: 1, startedAt: 1 });
  const b = jobs.reconcile(lost.id, () => null);
  assert.equal(b.outcome, "interrupted");
  assert.equal(b.exitCode, EXIT.interrupted);

  // A live owner is left alone.
  const busy = setup(t, { isProcessAlive: () => true });
  const c = request();
  busy.writeRequest(c);
  busy.claim(c.id);
  assert.equal(busy.reconcile(c.id, () => null), null);
});

test("reconcile reports a published archive's omissions as exit 2", (t) => {
  const jobs = setup(t, { isProcessAlive: () => false });
  const r = request();
  jobs.writeRequest(r);
  jobs.claim(r.id, { pid: 1, startedAt: 1 });
  const receipt = jobs.reconcile(r.id, () => ({ archive: "C:\\b\\x.zip", size: 10, omissions: 2 }));
  assert.equal(receipt.outcome, "omissions");
  assert.equal(receipt.exitCode, EXIT.omissions);
});

test("receipts keep the request's trigger and set and the claim's time", (t) => {
  let clock = Date.parse("2026-12-15T02:00:00Z");
  const jobs = setup(t, { now: () => clock });
  const r = request({ trigger: "scheduled", setId: "nightly-0123456789abcdef0123456789abcdef" });
  jobs.writeRequest(r);
  jobs.claim(r.id);
  clock += 60_000;
  const receipt = jobs.writeReceipt(r.id, { outcome: "complete", exitCode: 0 });
  assert.equal(receipt.trigger, "scheduled");
  assert.equal(receipt.setId, "nightly-0123456789abcdef0123456789abcdef");
  assert.equal(receipt.startedAt, "2026-12-15T02:00:00.000Z");
  assert.equal(receipt.finishedAt, "2026-12-15T02:01:00.000Z");

  // A failure of a request that never got a claim still says what asked for it.
  const failed = request({ trigger: "cli" });
  jobs.writeRequest(failed);
  const f = jobs.writeReceipt(failed.id, { outcome: "failed", exitCode: 1 });
  assert.equal(f.trigger, "cli");
  assert.equal(f.setId, "manual");
  assert.equal(f.startedAt, undefined);
});

test("old receipts are pruned to the newest 100", (t) => {
  const jobs = setup(t);
  for (let i = 0; i < 105; i++) jobs.writeReceipt(newJobId(Date.now() + i), { outcome: "complete", exitCode: 0 });
  assert.equal(fs.readdirSync(jobs.dirs.receipts).length, 100);
});
