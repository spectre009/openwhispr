process.env.TZ = "America/Los_Angeles";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createScheduleSettings } = require("../../../src/helpers/backup/scheduleSettings");
const { createInventory } = require("../../../src/helpers/backup/inventory");
const { DEFAULT_SCHEDULE, renderTaskXml, slotHistory } = require("../../../src/helpers/backup/schedule");

const SID = "S-1-12-1-1111111111-2222222222-3333333333-4444444444";
const OTHER = "S-1-5-21-9999";
const EXE = "C:\\Programs\\OpenWhispr\\OpenWhispr.exe";
const URI = "\\Cortex\\openwhispr backup";

// A Task Scheduler stand-in that stores what it's given, and can be told to fail or alter it.
function fakeTask({ owner = SID, failRegister = false, alter = (x) => x } = {}) {
  const state = { xml: null, registered: [], unregistered: 0 };
  return {
    state,
    uri: URI,
    query: async () => ({ sid: SID, account: "CONTOSO\\user", exists: Boolean(state.xml), state: "Ready", xml: state.xml }),
    register: async (xml) => {
      if (failRegister) throw Object.assign(new Error("access denied"), { code: "TASK_FAILED" });
      state.registered.push(xml);
      state.xml = alter(xml);
      return state.xml;
    },
    unregister: async () => {
      state.unregistered++;
      const had = Boolean(state.xml);
      state.xml = null;
      return had;
    },
    disks: async (folders) => Object.fromEntries(folders.map((f) => [f, { disk: f.startsWith("E:") ? 2 : 0 }])),
    setOwner(xml) {
      state.xml = xml.replaceAll(SID, owner);
    },
  };
}

function setup(t, taskOpts, { failWrite = false, env = {} } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ow-sched-"));
  t.after(() => fs.promises.rm(userData, { recursive: true, force: true }));
  const store = { ...env };
  let clock = new Date(2026, 11, 14, 10, 0);
  const task = fakeTask(taskOpts);
  const settings = createScheduleSettings({
    userData,
    task,
    inventory: createInventory({ root: path.join(userData, "backups") }),
    readEnv: () => store,
    writeEnv: async (values) => {
      if (failWrite) throw new Error("disk full");
      Object.assign(store, values);
    },
    exePath: EXE,
    available: true,
    now: () => clock,
  });
  return { settings, task, store, tick: (ms) => (clock = new Date(clock.getTime() + ms)) };
}

const input = { enabled: true, days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], time: "02:00", destination: "E:\\Backups\\openwhispr" };

test("saving registers the task, checks it and writes the settings", async (t) => {
  const s = setup(t);
  const r = await s.settings.save(input);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(s.task.state.registered.length, 1);
  assert.match(s.store.BACKUP_SET_ID, /^nightly-[0-9a-f]{32}$/);
  assert.equal(s.store.BACKUP_SCHEDULE_ENABLED, "true");
  assert.deepEqual(r.state.task.problems, []);
  assert.equal(r.state.destination.sameDiskAsData, false);
  assert.equal(r.state.nextSlot, new Date(2026, 11, 15, 2).toISOString());

  // The set id never changes; a new folder isn't a change of when, so the last slot needs a backup.
  const id = s.store.BACKUP_SET_ID;
  const revised = s.store.BACKUP_SCHEDULE_REVISED_AT;
  s.tick(60_000);
  await s.settings.save({ ...input, destination: "F:\\other" });
  assert.equal(s.store.BACKUP_SET_ID, id);
  assert.equal(s.store.BACKUP_SCHEDULE_REVISED_AT, revised);
  s.tick(60_000);
  await s.settings.save({ ...input, destination: "F:\\other", time: "03:00" });
  assert.notEqual(s.store.BACKUP_SCHEDULE_REVISED_AT, revised);
});

test("a task Windows stored differently is put back and nothing is saved", async (t) => {
  const s = setup(t, { alter: (x) => x.replace("<Priority>6", "<Priority>7") });
  const r = await s.settings.save(input);
  assert.equal(r.code, "BACKUP_TASK_DRIFT");
  assert.match(r.problems[0], /Priority/);
  assert.equal(s.task.state.xml, null, "the new task removed: there was none before");
  assert.equal(s.store.BACKUP_SCHEDULE_ENABLED, undefined);
});

test("a failed settings write restores the previous task", async (t) => {
  const s = setup(t, {}, { failWrite: true });
  const previous = renderTaskXml({ sid: SID, command: EXE, schedule: { ...DEFAULT_SCHEDULE, time: "04:00" }, uri: URI, startDate: new Date(2026, 0, 1) });
  s.task.state.xml = previous;
  const r = await s.settings.save(input);
  assert.equal(r.code, "BACKUP_SETTINGS_WRITE");
  assert.equal(s.task.state.xml, previous);
});

test("a failed registration changes nothing; another user's task is never replaced", async (t) => {
  const failing = setup(t, { failRegister: true });
  assert.equal((await failing.settings.save(input)).code, "BACKUP_TASK_FAILED");
  assert.equal(failing.store.BACKUP_SCHEDULE_ENABLED, undefined);

  const taken = setup(t, { owner: OTHER });
  taken.task.setOwner(renderTaskXml({ sid: SID, command: EXE, schedule: DEFAULT_SCHEDULE, uri: URI, startDate: new Date() }));
  assert.equal((await taken.settings.save(input)).code, "BACKUP_TASK_OWNED_BY_OTHER");
  assert.equal(taken.task.state.registered.length, 0);
  const shown = await taken.settings.get();
  assert.equal(shown.task.ownedByOther, true);
});

test("turning it off removes the task; bad settings are refused before anything changes", async (t) => {
  const s = setup(t);
  await s.settings.save(input);
  const off = await s.settings.save({ ...input, enabled: false });
  assert.equal(off.success, true);
  assert.equal(s.task.state.xml, null);
  assert.deepEqual(off.state.task.problems, []);
  const bad = await s.settings.save({ ...input, time: "25:00" });
  assert.deepEqual(bad.errors, ["time"]);
  const noFolder = await s.settings.save({ ...input, destination: "" });
  assert.deepEqual(noFolder.errors, ["destination"]);
});

test("saves run one at a time", async (t) => {
  const s = setup(t);
  const [a, b] = await Promise.all([s.settings.save(input), s.settings.save({ ...input, time: "03:00" })]);
  assert.equal(a.success && b.success, true);
  assert.equal(s.store.BACKUP_SCHEDULE_TIME, "03:00");
  assert.equal(s.task.state.registered.length, 2);
});

test("the strip shows each slot as ok, left something out, failed, missed or pending", () => {
  const SET = "nightly-0123456789abcdef0123456789abcdef";
  const schedule = { ...DEFAULT_SCHEDULE, enabled: true, setId: SET, destination: "E:\\b" };
  const now = new Date(2026, 11, 14, 2, 30);
  const pub = (d, omissions = []) => ({ setId: SET, destination: "E:\\b", categories: schedule.categories, snapshotAt: d.toISOString(), omissions, jobId: d.toISOString() });
  const history = slotHistory({
    now,
    schedule,
    publications: [pub(new Date(2026, 11, 10, 2, 1)), pub(new Date(2026, 11, 11, 9), ["missing"])],
    attempts: [{ setId: SET, slot: new Date(2026, 11, 12, 2).toISOString(), at: new Date(2026, 11, 12, 2, 1).toISOString(), exitCode: 4 }],
    days: 5,
  });
  assert.deepEqual(
    history.map((h) => [new Date(h.slot).getDate(), h.status]),
    [[10, "ok"], [11, "omissions"], [12, "failed"], [13, "missed"], [14, "pending"]]
  );
});

test("the strip doesn't call nights before the schedule was saved missed", () => {
  const SET = "nightly-0123456789abcdef0123456789abcdef";
  const now = new Date(2026, 11, 14, 22, 57);
  const schedule = {
    ...DEFAULT_SCHEDULE,
    enabled: true,
    setId: SET,
    destination: "E:\\b",
    revisedAt: new Date(2026, 11, 13, 9).toISOString(),
  };
  const history = slotHistory({
    now,
    schedule,
    publications: [{ setId: SET, destination: "E:\\b", categories: schedule.categories, snapshotAt: new Date(2026, 11, 11, 2, 5).toISOString(), omissions: [], jobId: "j" }],
    days: 4,
  });
  assert.deepEqual(
    history.map((h) => [new Date(h.slot).getDate(), h.status]),
    [[11, "ok"], [12, "before"], [13, "before"], [14, "missed"]]
  );
});
