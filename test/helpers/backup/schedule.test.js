// Slots are local wall-clock times, so these tests pin a zone with US daylight saving.
process.env.TZ = "America/Los_Angeles";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  DEFAULT_SCHEDULE,
  normalizeSchedule,
  scheduleFromEnv,
  scheduleToEnv,
  wallClockInstant,
  lastSlotAtOrBefore,
  nextSlotAfter,
  slotsBetween,
  isDue,
  renderTaskXml,
  verifyTaskXml,
  taskOwner,
  taskName,
  newSetId,
} = require("../../../src/helpers/backup/schedule");

const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const SET = "nightly-0123456789abcdef0123456789abcdef";
const DEST = "E:\\Backups\\openwhispr";

const schedule = (over = {}) => ({
  ...DEFAULT_SCHEDULE,
  enabled: true,
  destination: DEST,
  setId: SET,
  revisedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});
const pub = (snapshotAt, over = {}) => ({
  setId: SET,
  destination: DEST,
  categories: ["history", "settings", "recordings", "logs"],
  snapshotAt: snapshotAt.toISOString(),
  ...over,
});

test("the zone under test has daylight saving", () => {
  assert.notEqual(local(2027, 1, 15).getTimezoneOffset(), local(2027, 7, 15).getTimezoneOffset());
});

test("settings normalize, round-trip through .env and name what they reject", () => {
  const { schedule: s, errors } = normalizeSchedule({
    enabled: "true",
    days: "MON, wed ,bogus",
    time: "02:30",
    destination: DEST,
    categories: "history,recordings,keys",
    keepDaily: "3",
    keepWeekly: 0,
    keepMonthly: "12",
    sizeCapGb: "25",
    setId: SET,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(s.days, ["mon", "wed"]);
  assert.deepEqual(s.categories, ["history", "recordings"]);
  assert.equal(s.sizeCapGb, 25);
  assert.deepEqual(scheduleFromEnv(scheduleToEnv(s)).schedule, s);

  const bad = normalizeSchedule({
    days: "x",
    time: "25:00",
    destination: "relative",
    categories: "recordings",
    keepDaily: -1,
    sizeCapGb: "0.5",
    setId: "nightly",
  });
  assert.deepEqual(bad.errors.sort(), ["categories", "days", "destination", "keepDaily", "setId", "sizeCapGb", "time"]);
  assert.deepEqual(bad.schedule.days, DEFAULT_SCHEDULE.days);
});

test("the destination falls back to the Back up now folder", () => {
  assert.equal(scheduleFromEnv({ BACKUP_DESTINATION: "D:\\b" }).schedule.destination, "D:\\b");
  assert.equal(
    scheduleFromEnv({ BACKUP_DESTINATION: "D:\\b", BACKUP_SCHEDULE_DESTINATION: "E:\\n" }).schedule.destination,
    "E:\\n"
  );
});

test("set ids are 128 random bits and task names follow the channel", () => {
  assert.match(newSetId(), /^nightly-[0-9a-f]{32}$/);
  assert.notEqual(newSetId(), newSetId());
  assert.equal(taskName("production"), "openwhispr backup");
  assert.equal(taskName("staging"), "openwhispr-staging backup");
});

test("a time skipped by spring-forward runs at the end of the gap, as Windows does", () => {
  // 2027-03-14: 02:00 PST becomes 03:00 PDT.
  const at0200 = wallClockInstant(2027, 2, 14, 2, 0);
  const at0230 = wallClockInstant(2027, 2, 14, 2, 30);
  assert.equal(at0200.getTime(), at0230.getTime());
  assert.equal(at0200.getHours(), 3);
  assert.equal(at0200.getMinutes(), 0);
  assert.equal(wallClockInstant(2027, 2, 14, 3, 30).getHours(), 3);
});

test("a time repeated by fall-back counts once, at its first occurrence", () => {
  // 2027-11-07: 02:00 PDT becomes 01:00 PST; 01:30 happens twice.
  const first = wallClockInstant(2027, 10, 7, 1, 30);
  assert.equal(first.getTimezoneOffset(), 420); // still PDT
  const afterSecond = new Date(first.getTime() + 61 * 60_000); // 01:31 PST
  const s = schedule({ time: "01:30" });
  assert.equal(lastSlotAtOrBefore(afterSecond, s.days, s.time).getTime(), first.getTime());
});

test("the last slot follows the chosen days and the time", () => {
  const weekdays = ["mon", "tue", "wed", "thu", "fri"];
  // Saturday 2026-12-19 10:00 → Friday 02:00.
  assert.equal(lastSlotAtOrBefore(local(2026, 12, 19, 10), weekdays, "02:00").getTime(), local(2026, 12, 18, 2).getTime());
  // 01:59 on a weekday → the day before.
  assert.equal(lastSlotAtOrBefore(local(2026, 12, 16, 1, 59), weekdays, "02:00").getTime(), local(2026, 12, 15, 2).getTime());
  // Exactly the slot counts.
  assert.equal(lastSlotAtOrBefore(local(2026, 12, 16, 2), weekdays, "02:00").getTime(), local(2026, 12, 16, 2).getTime());
  assert.equal(nextSlotAfter(local(2026, 12, 18, 3), weekdays, "02:00").getTime(), local(2026, 12, 21, 2).getTime());
  assert.equal(slotsBetween(local(2026, 12, 14), local(2026, 12, 20, 23), weekdays, "02:00").length, 5);
});

test("due when the last slot has no backup of this set taken at or after it", () => {
  const now = local(2026, 12, 16, 8);
  const slot = local(2026, 12, 16, 2);
  const s = schedule();
  assert.deepEqual(isDue({ now, schedule: s, publications: [] }), { due: true, reason: "due", slot });
  // Taken at 02:00 and published later: covered.
  assert.equal(isDue({ now, schedule: s, publications: [pub(slot)] }).reason, "covered");
  // A catch-up that took its snapshot at 01:59 doesn't cover the 02:00 slot.
  assert.equal(isDue({ now, schedule: s, publications: [pub(local(2026, 12, 16, 1, 59))] }).due, true);
});

test("only this set, this folder and at least these categories cover a slot", () => {
  const now = local(2026, 12, 16, 8);
  const at = local(2026, 12, 16, 2, 5);
  const s = schedule({ categories: ["history", "recordings"] });
  const due = (p) => isDue({ now, schedule: s, publications: [p] }).due;
  assert.equal(due(pub(at, { setId: "manual" })), true);
  assert.equal(due(pub(at, { setId: "nightly-ffffffffffffffffffffffffffffffff" })), true);
  assert.equal(due(pub(at, { destination: "F:\\elsewhere" })), true);
  assert.equal(due(pub(at, { categories: ["history"] })), true);
  assert.equal(due(pub(at, { destination: "e:\\backups\\OpenWhispr\\" })), false);
  assert.equal(due(pub(at, { categories: ["history", "recordings", "settings"] })), false);
});

test("a backup dated in the future doesn't hide every later slot", () => {
  const now = local(2026, 12, 16, 8);
  const s = schedule();
  assert.equal(isDue({ now, schedule: s, publications: [pub(local(2027, 6, 1))] }).due, true);
});

test("edits are prospective: slots before the last save are never due", () => {
  const now = local(2026, 12, 16, 10);
  const s = schedule({ time: "09:00", revisedAt: local(2026, 12, 16, 9, 30).toISOString() });
  assert.equal(isDue({ now, schedule: s }).reason, "no-slot");
  assert.equal(isDue({ now: local(2026, 12, 17, 9, 5), schedule: s }).due, true);
  assert.equal(isDue({ now, schedule: { ...s, enabled: false } }).reason, "off");
});

test("a failed attempt is retried after an hour; an unplugged drive at every trigger", () => {
  const s = schedule();
  const slot = local(2026, 12, 16, 2);
  const attempt = (exitCode) => [{ slot: slot.toISOString(), at: local(2026, 12, 16, 8).toISOString(), exitCode }];
  assert.equal(isDue({ now: local(2026, 12, 16, 8, 30), schedule: s, attempts: attempt(1) }).reason, "backoff");
  assert.equal(isDue({ now: local(2026, 12, 16, 9, 1), schedule: s, attempts: attempt(1) }).due, true);
  assert.equal(isDue({ now: local(2026, 12, 16, 8, 30), schedule: s, attempts: attempt(4) }).due, true);
});

const SID = "S-1-12-1-1111111111-2222222222-3333333333-4444444444";
const want = {
  sid: SID,
  account: "CONTOSO\\user",
  command: "C:\\Users\\me\\AppData\\Local\\Programs\\OpenWhispr\\OpenWhispr.exe",
  schedule: schedule({ days: ["sun", "mon", "wed"] }),
  uri: "\\Cortex\\openwhispr backup",
};

// What Export-ScheduledTask returns for renderTaskXml's definition (reordered, defaults added,
// trigger users as DOMAIN\name, RunLevel dropped): measured on Windows 11, 2026-12-14.
function asExported(xml) {
  return xml
    .replace("      <RunLevel>LeastPrivilege</RunLevel>\r\n", "")
    .replace(/(<(?:LogonTrigger|SessionStateChangeTrigger)>[\s\S]*?<UserId>)S-1-[^<]+/g, "$1CONTOSO\\user")
    .replace("  </Settings>", "    <IdleSettings>\r\n      <StopOnIdleEnd>true</StopOnIdleEnd>\r\n    </IdleSettings>\r\n    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>\r\n  </Settings>");
}

test("the task XML is what Windows stores, and its export matches", () => {
  const xml = renderTaskXml({ ...want, startDate: local(2026, 12, 15) });
  assert.match(xml, /<StartBoundary>2026-12-15T02:00:00<\/StartBoundary>/);
  assert.match(xml, /<Arguments>--backup scheduled --job auto --max-wait-sec 6600<\/Arguments>/);
  assert.deepEqual(verifyTaskXml(asExported(xml), want), []);
  assert.equal(taskOwner(asExported(xml)), SID);

  const probe = fs.readFileSync(path.join(__dirname, "fixtures", "task-export-probe.xml"), "utf8");
  assert.equal(taskOwner(probe), SID);
  assert.ok(verifyTaskXml(probe, want).some((p) => p.startsWith("Command")));
});

test("every drift is named", () => {
  const base = asExported(renderTaskXml({ ...want, startDate: local(2026, 12, 15) }));
  const drift = (from, to) => verifyTaskXml(base.replace(from, to), want);
  assert.match(drift("T02:00:00", "T03:00:00")[0], /^Time/);
  assert.match(drift("T02:00:00<", "T02:00:00-08:00<")[0], /offset/);
  assert.match(drift("<Monday />", "")[0], /^Days/);
  assert.match(drift("InteractiveToken", "Password")[0], /LogonType/);
  assert.match(drift("<Priority>6", "<Priority>7")[0], /Priority/);
  assert.match(drift("OpenWhispr.exe", "Other.exe")[0], /Command/);
  assert.match(drift("--max-wait-sec 6600", "")[0], /Arguments/);
  assert.match(drift(`<UserId>${SID}`, "<UserId>S-1-5-21-1")[0], /another user/);
  assert.match(drift("<Delay>PT2M</Delay>", "<Delay>PT30M</Delay>")[0], /delay/);
  assert.match(drift("</Settings>", "<Enabled>false</Enabled></Settings>")[0], /Enabled/);
  assert.match(drift("</Triggers>", "<BootTrigger></BootTrigger></Triggers>")[0], /extra trigger/);
});
