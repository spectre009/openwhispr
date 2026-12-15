const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createBackupHealth,
  evaluateHealth,
  longestGapDays,
} = require("../../../src/helpers/backup/backupHealth");

const ALL_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const NOW = new Date("2026-12-14T12:00:00Z");
const daysAgo = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const schedule = (over = {}) => ({
  enabled: true,
  days: ALL_DAYS,
  categories: ["database", "settings"],
  setId: "nightly-a",
  revisedAt: daysAgo(30),
  ...over,
});
const pub = (ago, categories = ["database", "settings"]) => ({
  snapshotAt: daysAgo(ago),
  categories,
});

test("longestGapDays: daily, weekdays, one day a week, none", () => {
  assert.equal(longestGapDays(ALL_DAYS), 1);
  assert.equal(longestGapDays(["mon", "tue", "wed", "thu", "fri"]), 3);
  assert.equal(longestGapDays(["sun"]), 7);
  assert.equal(longestGapDays(["mon", "thu"]), 4);
  assert.equal(longestGapDays([]), 7);
});

test("daily schedule is overdue after more than 3 days", () => {
  const ok = evaluateHealth({ now: NOW, schedule: schedule(), publications: [pub(3)] });
  assert.equal(ok.overdue, false);
  assert.equal(ok.thresholdDays, 3);
  assert.equal(ok.days, 3);
  const late = evaluateHealth({ now: NOW, schedule: schedule(), publications: [pub(3.1)] });
  assert.equal(late.overdue, true);
  assert.equal(late.lastGoodAt, daysAgo(3.1));
});

test("a Sundays-only schedule waits 8 days", () => {
  const s = schedule({ days: ["sun"] });
  assert.equal(evaluateHealth({ now: NOW, schedule: s, publications: [pub(7.5)] }).overdue, false);
  const late = evaluateHealth({ now: NOW, schedule: s, publications: [pub(8.5)] });
  assert.equal(late.overdue, true);
  assert.equal(late.thresholdDays, 8);
});

test("only backups with at least the schedule's categories count, from any set", () => {
  const r = evaluateHealth({
    now: NOW,
    schedule: schedule(),
    publications: [pub(1, ["database"]), pub(5, ["database", "settings", "recordings"])],
  });
  assert.equal(r.overdue, true);
  assert.equal(r.lastGoodAt, daysAgo(5));
});

test("without any backup the clock starts when the nightly was turned on", () => {
  assert.equal(
    evaluateHealth({ now: NOW, schedule: schedule({ revisedAt: daysAgo(2) }) }).overdue,
    false
  );
  assert.equal(
    evaluateHealth({ now: NOW, schedule: schedule({ revisedAt: daysAgo(4) }) }).overdue,
    true
  );
});

test("backups dated more than a day ahead are ignored", () => {
  const r = evaluateHealth({ now: NOW, schedule: schedule(), publications: [pub(-5), pub(6)] });
  assert.equal(r.lastGoodAt, daysAgo(6));
  assert.equal(r.overdue, true);
});

test("lastFailure is this set's newest failure after the last good backup", () => {
  const r = evaluateHealth({
    now: NOW,
    schedule: schedule(),
    publications: [pub(2)],
    attempts: [
      { setId: "nightly-a", exitCode: 4, at: daysAgo(3) }, // before the good one
      { setId: "nightly-a", exitCode: 2, at: daysAgo(1.5) }, // omissions: not a failure
      { setId: "nightly-b", exitCode: 1, at: daysAgo(1) }, // another set
      { setId: "nightly-a", exitCode: 5, at: daysAgo(1.2) },
      { setId: "nightly-a", exitCode: 1, at: daysAgo(1.8) },
    ],
  });
  assert.deepEqual(r.lastFailure, { exitCode: 5, at: daysAgo(1.2) });
});

test("disabled schedule is never overdue", () => {
  assert.deepEqual(evaluateHealth({ now: NOW, schedule: schedule({ enabled: false }) }), {
    enabled: false,
    overdue: false,
  });
});

test("notifies at most once a calendar day while overdue, and reports changes", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ow-health-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let now = new Date(2026, 11, 14, 9, 0, 0);
  let publications = [];
  const notified = [];
  const changes = [];
  const make = () =>
    createBackupHealth({
      userData,
      readSchedule: () => schedule({ revisedAt: new Date(2026, 11, 1).toISOString() }),
      inventory: { publications: () => publications, attempts: () => [] },
      onChange: (h) => changes.push(h.overdue),
      notify: (h) => notified.push(h.days),
      now: () => now,
    });
  const health = make();

  assert.equal(health.refresh().overdue, true);
  health.refresh();
  assert.equal(notified.length, 1);
  assert.deepEqual(changes, [true]);

  // A restart the same day doesn't notify again (state is on disk).
  make().refresh();
  assert.equal(notified.length, 1);

  now = new Date(2026, 11, 15, 9, 0, 0);
  health.refresh();
  assert.equal(notified.length, 2);

  publications = [{ snapshotAt: now.toISOString(), categories: ["database", "settings"] }];
  assert.equal(health.refresh().overdue, false);
  assert.equal(changes.at(-1), false);
  now = new Date(2026, 11, 16, 9, 0, 0);
  health.refresh();
  assert.equal(notified.length, 2);
});

test("a throwing reader keeps the last health", () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ow-health-"));
  try {
    const health = createBackupHealth({
      userData,
      readSchedule: () => {
        throw new Error("boom");
      },
      inventory: { publications: () => [], attempts: () => [] },
    });
    assert.deepEqual(health.refresh(), { enabled: false, overdue: false });
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
