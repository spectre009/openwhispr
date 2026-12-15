const test = require("node:test");
const assert = require("node:assert/strict");

// The Nightly card's pure helpers (settings/backups/scheduleFormat.ts).

let f;
test.before(async () => {
  f = await import("../../src/components/settings/backups/scheduleFormat.ts");
});

const SAVED = {
  enabled: true,
  days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
  time: "02:00",
  destination: "E:\\Backups\\openwhispr",
  categories: ["history", "settings", "recordings", "logs"],
  keepDaily: 7,
  keepWeekly: 4,
  keepMonthly: 6,
  sizeCapGb: null,
  setId: "nightly-" + "a".repeat(32),
  revisedAt: "2026-12-01T00:00:00.000Z",
};

test("a draft round-trips to the same input, and edits show as changes", () => {
  const draft = f.draftFrom(SAVED);
  assert.deepEqual(draft.days, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
  assert.equal(f.draftChanged(draft, SAVED), false);
  assert.equal(f.draftProblem(draft), null);
  assert.deepEqual(f.draftToInput(draft), {
    enabled: true,
    days: draft.days,
    time: "02:00",
    destination: SAVED.destination,
    categories: SAVED.categories,
    keepDaily: 7,
    keepWeekly: 4,
    keepMonthly: 6,
    sizeCapGb: null,
  });
  assert.equal(f.draftChanged({ ...draft, keepDaily: "8" }, SAVED), true);
  assert.equal(f.draftChanged({ ...draft, capOn: true }, SAVED), true);
  // A cap typed while off doesn't count until it's on.
  assert.equal(f.draftChanged({ ...draft, capGb: "40" }, SAVED), false);
  assert.equal(f.draftToInput({ ...draft, capOn: true, capGb: "12.34" }).sizeCapGb, 12.3);
});

test("draftProblem names the first thing to fix", () => {
  const d = f.draftFrom(SAVED);
  assert.equal(f.draftProblem({ ...d, days: [] }), "days");
  assert.equal(f.draftProblem({ ...d, time: "25:00" }), "time");
  assert.equal(f.draftProblem({ ...d, categories: [] }), "categories");
  assert.equal(f.draftProblem({ ...d, keepWeekly: "1.5" }), "keep");
  assert.equal(f.draftProblem({ ...d, keepMonthly: "" }), "keep");
  assert.equal(
    f.draftProblem({ ...d, keepDaily: "0", keepWeekly: "0", keepMonthly: "0" }),
    "keepTotal"
  );
  assert.equal(f.draftProblem({ ...d, capOn: true, capGb: "0.5" }), "cap");
  assert.equal(f.draftProblem({ ...d, destination: "" }), "destination");
  assert.equal(f.draftProblem({ ...d, enabled: false, destination: "" }), null);
});

test("recordings go with History, days keep Monday-first order, presets", () => {
  assert.deepEqual(f.toggleScheduleCategory(["settings"], "recordings", true), [
    "history",
    "settings",
    "recordings",
  ]);
  assert.deepEqual(f.toggleScheduleCategory(["history", "recordings", "logs"], "history", false), [
    "logs",
  ]);
  assert.deepEqual(f.toggleDay(["fri", "mon"], "sun", true), ["mon", "fri", "sun"]);
  assert.equal(f.dayPreset(f.PRESET_DAYS.weekdays), "weekdays");
  assert.equal(f.dayPreset(f.PRESET_DAYS.everyDay), "everyDay");
  assert.equal(f.dayPreset(["sun"]), null);
});

test("day labels follow the locale and start on the right weekday", () => {
  const en = f.dayLabels("en");
  assert.equal(en.mon, "Mon");
  assert.equal(en.sun, "Sun");
  assert.equal(f.dayLabels("de").mon, "Mo");
});

test("the retention estimate and the cap's fit", () => {
  const d = f.draftFrom(SAVED);
  const GB = 1e9;
  const est = f.retentionEstimate(d, 1.9 * GB);
  assert.equal(est.maxCount, 17);
  assert.ok(Math.abs(est.bytes - 32.3 * GB) < 1);
  assert.equal(est.fits, null);
  assert.equal(est.capTrims, false);
  const capped = f.retentionEstimate({ ...d, capOn: true, capGb: "25" }, 1.9 * GB);
  assert.equal(capped.fits, 13);
  assert.equal(capped.capTrims, true);
  assert.equal(f.retentionEstimate({ ...d, capOn: true, capGb: "1" }, 1.9 * GB).fits, 1);
  assert.equal(f.retentionEstimate(d, null).bytes, null);
});

test("the task's state in one word", () => {
  const state = (task, available = true) => ({ available, task: { available, ...task } });
  assert.equal(f.taskStatus({ available: false }, true), "unavailable");
  assert.equal(f.taskStatus(state({ readable: false }), true), "unreadable");
  assert.equal(f.taskStatus(state({ readable: true, exists: false }), true), "missing");
  assert.equal(f.taskStatus(state({ readable: true, exists: false }), false), "off");
  assert.equal(
    f.taskStatus(state({ readable: true, exists: true, ownedByOther: true }), true),
    "ownedByOther"
  );
  assert.equal(
    f.taskStatus(state({ readable: true, exists: true, problems: ["present-while-off"] }), false),
    "presentWhileOff"
  );
  assert.equal(
    f.taskStatus(state({ readable: true, exists: true, problems: ["time"] }), true),
    "outOfSync"
  );
  const ok = { readable: true, exists: true, problems: [] };
  assert.equal(f.taskStatus(state({ ...ok, state: "Ready" }), true), "inSync");
  assert.equal(f.taskStatus(state({ ...ok, state: "Running" }), true), "running");
  assert.equal(f.taskStatus(state({ ...ok, state: "Disabled" }), true), "disabled");
});

test("Last Run Result in words", () => {
  assert.equal(f.lastResultKey(0), "exit0");
  assert.equal(f.lastResultKey(4), "exit4");
  assert.equal(f.lastResultKey(0x41301), "running");
  assert.equal(f.lastResultKey(0x41303), "never");
  assert.equal(f.lastResultKey(0x800710e0), "other");
  assert.equal(f.lastResultKey(null), null);
});
