// The nightly backup's schedule, without side effects: its settings (kept in .env as BACKUP_*),
// which scheduled slot a moment belongs to, whether that slot still needs a backup, and the
// Windows task that runs it (the XML we register and the check of what Windows stored).
//
// Slots follow Task Scheduler's rules, since the task decides when the client runs: the start
// time is local wall-clock time (the XML's StartBoundary carries no offset, so it follows daylight
// saving); a time that doesn't exist on a spring-forward day runs at the first valid instant after
// the gap; a time repeated on a fall-back day runs once, at its first occurrence.

const crypto = require("crypto");
const path = require("path");

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]; // Date#getDay order
const XML_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SCHEDULE_CATEGORIES = ["history", "settings", "recordings", "logs"];

const TASK_PATH = "\\Cortex\\";
const TASK_SOURCE = "cortex/openwhispr";
const TASK_AUTHOR = "Cortex";
const TASK_DOCUMENTATION = "https://github.com/spectre009/openwhispr";
const TASK_DESCRIPTION =
  "OpenWhispr nightly backup: a verified ZIP of your history, settings, recordings and logs " +
  "to the folder chosen in Settings > Backups. If it does not run, nothing new is backed up.";
const TASK_LIMIT = "PT2H";
const TASK_PRIORITY = "6";
const TRIGGER_DELAY = "PT2M";
// Inside the task's 2 h limit, so the client reports "still running" before Windows kills it.
const CLIENT_MAX_WAIT_SEC = 6600;
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SCHEDULE = Object.freeze({
  enabled: false,
  days: [...DAYS],
  time: "02:00",
  destination: "",
  categories: [...SCHEDULE_CATEGORIES],
  keepDaily: 7,
  keepWeekly: 4,
  keepMonthly: 6,
  sizeCapGb: null,
  setId: "",
  revisedAt: null,
});

const ENV_KEYS = Object.freeze({
  enabled: "BACKUP_SCHEDULE_ENABLED",
  days: "BACKUP_SCHEDULE_DAYS",
  time: "BACKUP_SCHEDULE_TIME",
  destination: "BACKUP_SCHEDULE_DESTINATION",
  categories: "BACKUP_SCHEDULE_CATEGORIES",
  revisedAt: "BACKUP_SCHEDULE_REVISED_AT",
  keepDaily: "BACKUP_KEEP_DAILY",
  keepWeekly: "BACKUP_KEEP_WEEKLY",
  keepMonthly: "BACKUP_KEEP_MONTHLY",
  sizeCapGb: "BACKUP_SIZE_CAP_GB",
  setId: "BACKUP_SET_ID",
});

const SET_ID_PATTERN = /^nightly-[0-9a-f]{32}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

function newSetId(randomBytes = crypto.randomBytes) {
  return `nightly-${randomBytes(16).toString("hex")}`;
}

function taskName(channel) {
  return !channel || channel === "production"
    ? "openwhispr backup"
    : `openwhispr-${channel} backup`;
}

function taskArguments() {
  return `--backup scheduled --job auto --max-wait-sec ${CLIENT_MAX_WAIT_SEC}`;
}

function intIn(value, min, max) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * Checks settings from the UI or .env. Returns `{ schedule, errors }`: unknown or malformed
 * values fall back to the default and are named in `errors`.
 */
function normalizeSchedule(raw = {}) {
  const errors = [];
  const s = { ...DEFAULT_SCHEDULE, days: [...DEFAULT_SCHEDULE.days] };
  s.categories = [...DEFAULT_SCHEDULE.categories];

  if (raw.enabled !== undefined) s.enabled = raw.enabled === true || raw.enabled === "true";

  if (raw.days !== undefined) {
    const list = Array.isArray(raw.days) ? raw.days : String(raw.days).split(",");
    const days = DAYS.filter((d) => list.map((x) => String(x).trim().toLowerCase()).includes(d));
    if (days.length > 0) s.days = days;
    else errors.push("days");
  }

  if (raw.time !== undefined) {
    if (TIME_PATTERN.test(String(raw.time))) s.time = String(raw.time);
    else errors.push("time");
  }

  if (raw.destination !== undefined) {
    const d = String(raw.destination).trim();
    if (d === "" || (path.win32.isAbsolute(d) && d.length <= 1000)) s.destination = d;
    else errors.push("destination");
  }

  if (raw.categories !== undefined) {
    const list = Array.isArray(raw.categories) ? raw.categories : String(raw.categories).split(",");
    const cats = SCHEDULE_CATEGORIES.filter((c) => list.map((x) => String(x).trim()).includes(c));
    if (cats.length === 0 || (cats.includes("recordings") && !cats.includes("history"))) {
      errors.push("categories");
    } else {
      s.categories = cats;
    }
  }

  for (const [key, max] of [
    ["keepDaily", 366],
    ["keepWeekly", 260],
    ["keepMonthly", 120],
  ]) {
    if (raw[key] === undefined || raw[key] === "") continue;
    const n = intIn(raw[key], 0, max);
    if (n === null) errors.push(key);
    else s[key] = n;
  }
  if (s.keepDaily + s.keepWeekly + s.keepMonthly === 0) {
    errors.push("keep");
    s.keepDaily = DEFAULT_SCHEDULE.keepDaily;
  }

  if (raw.sizeCapGb !== undefined && raw.sizeCapGb !== null && raw.sizeCapGb !== "") {
    const n = Number(raw.sizeCapGb);
    if (Number.isFinite(n) && n >= 1 && n <= 100_000) s.sizeCapGb = Math.round(n * 10) / 10;
    else errors.push("sizeCapGb");
  }

  if (raw.setId !== undefined && raw.setId !== "") {
    if (SET_ID_PATTERN.test(String(raw.setId))) s.setId = String(raw.setId);
    else errors.push("setId");
  }

  if (raw.revisedAt !== undefined && raw.revisedAt !== null && raw.revisedAt !== "") {
    const t = Date.parse(raw.revisedAt);
    if (Number.isNaN(t)) errors.push("revisedAt");
    else s.revisedAt = new Date(t).toISOString();
  }

  return { schedule: s, errors };
}

function scheduleFromEnv(env = {}) {
  const raw = {};
  for (const [field, key] of Object.entries(ENV_KEYS)) {
    if (env[key] !== undefined) raw[field] = env[key];
  }
  if (raw.destination === undefined && env.BACKUP_DESTINATION)
    raw.destination = env.BACKUP_DESTINATION;
  return normalizeSchedule(raw);
}

function scheduleToEnv(s) {
  return {
    [ENV_KEYS.enabled]: s.enabled ? "true" : "false",
    [ENV_KEYS.days]: s.days.join(","),
    [ENV_KEYS.time]: s.time,
    [ENV_KEYS.destination]: s.destination,
    [ENV_KEYS.categories]: s.categories.join(","),
    [ENV_KEYS.revisedAt]: s.revisedAt ?? "",
    [ENV_KEYS.keepDaily]: String(s.keepDaily),
    [ENV_KEYS.keepWeekly]: String(s.keepWeekly),
    [ENV_KEYS.keepMonthly]: String(s.keepMonthly),
    [ENV_KEYS.sizeCapGb]: s.sizeCapGb === null ? "" : String(s.sizeCapGb),
    [ENV_KEYS.setId]: s.setId,
  };
}

// ---------------------------------------------------------------------------------------------- //
// Slots
// ---------------------------------------------------------------------------------------------- //

const wallKey = (d) =>
  Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());

/**
 * The instant Task Scheduler runs a local wall-clock time on a date: the time itself, its first
 * occurrence when a fall-back repeats it, or the first valid instant after a spring-forward gap.
 */
function wallClockInstant(year, month, day, hour, minute) {
  const t = new Date(year, month, day, hour, minute, 0, 0);
  const target = Date.UTC(year, month, day, hour, minute);
  if (wallKey(t) === target) return earliestOccurrence(t, target);
  // In a gap JavaScript moves forward by the gap's length; Windows runs at the gap's end.
  let lo = t.getTime() - 4 * 3600_000;
  let hi = t.getTime();
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 2 / 60_000) * 60_000;
    if (wallKey(new Date(mid)) >= target) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}

function earliestOccurrence(t, target) {
  // A repeated hour: an hour earlier can show the same wall clock time.
  for (const back of [60, 30]) {
    const e = new Date(t.getTime() - back * 60_000);
    if (wallKey(e) === target) return e;
  }
  return t;
}

/** The latest slot at or before `now` (a Date), or null when none in the last 8 days. */
function lastSlotAtOrBefore(now, days, time) {
  const [hour, minute] = time.split(":").map(Number);
  const wanted = new Set(days.map((d) => DAYS.indexOf(d)));
  for (let back = 0; back <= 8; back++) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12);
    if (!wanted.has(date.getDay())) continue;
    const slot = wallClockInstant(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      hour,
      minute
    );
    if (slot.getTime() <= now.getTime()) return slot;
  }
  return null;
}

/** The next slot strictly after `now`, or null. */
function nextSlotAfter(now, days, time) {
  const [hour, minute] = time.split(":").map(Number);
  const wanted = new Set(days.map((d) => DAYS.indexOf(d)));
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, 12);
    if (!wanted.has(date.getDay())) continue;
    const slot = wallClockInstant(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      hour,
      minute
    );
    if (slot.getTime() > now.getTime()) return slot;
  }
  return null;
}

/** The slots in [from, to], oldest first. */
function slotsBetween(from, to, days, time) {
  const out = [];
  let cursor = to;
  for (let i = 0; i < 400; i++) {
    const slot = lastSlotAtOrBefore(cursor, days, time);
    if (!slot || slot.getTime() < from.getTime()) break;
    out.unshift(slot);
    cursor = new Date(slot.getTime() - 60_000);
  }
  return out;
}

function sameFolder(a, b) {
  if (!a || !b) return false;
  const norm = (p) =>
    path.win32
      .resolve(p)
      .replace(/[\\/]+$/, "")
      .toLowerCase();
  return norm(a) === norm(b);
}

const covers = (have, want) => want.every((c) => have.includes(c));

/**
 * Whether a publication counts for the schedule: this set, this folder, at least its categories,
 * and not dated in the future (a clock set wrong once must not hide every later slot).
 */
function countsForSchedule(pub, schedule, now) {
  const at = Date.parse(pub.snapshotAt);
  return (
    pub.setId === schedule.setId &&
    sameFolder(pub.destination, schedule.destination) &&
    Array.isArray(pub.categories) &&
    covers(pub.categories, schedule.categories) &&
    Number.isFinite(at) &&
    at <= now.getTime() + FUTURE_TOLERANCE_MS
  );
}

/** The newest publication taken at or after `slot` that counts for the schedule, or null. */
function coveringPublication(slot, schedule, publications, now) {
  let best = null;
  for (const p of publications) {
    if (!countsForSchedule(p, schedule, now)) continue;
    const at = Date.parse(p.snapshotAt);
    if (at < slot.getTime()) continue;
    if (!best || at > Date.parse(best.snapshotAt)) best = p;
  }
  return best;
}

/**
 * Whether the task's run at `now` should back up. Returns `{ due, reason, slot }`; reasons:
 * off, no-slot (none yet, or only before the schedule's last save), covered, backoff, due.
 */
function isDue({ now, schedule, publications = [], attempts = [] }) {
  if (!schedule.enabled) return { due: false, reason: "off", slot: null };
  const slot = lastSlotAtOrBefore(now, schedule.days, schedule.time);
  const revised = schedule.revisedAt ? Date.parse(schedule.revisedAt) : null;
  if (!slot || (revised !== null && slot.getTime() < revised)) {
    return { due: false, reason: "no-slot", slot: null };
  }
  if (coveringPublication(slot, schedule, publications, now)) {
    return { due: false, reason: "covered", slot };
  }
  const key = slot.toISOString();
  const last = attempts
    .filter((a) => a.slot === key)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (
    last &&
    (last.exitCode === 1 || last.exitCode === 5) &&
    now.getTime() - Date.parse(last.at) < RETRY_AFTER_FAILURE_MS
  ) {
    return { due: false, reason: "backoff", slot };
  }
  return { due: true, reason: "due", slot };
}

/**
 * One entry per scheduled slot in the last `days` days (oldest first), for the card's strip:
 * ok / omissions (a backup of the set taken between this slot and the next), failed (the task's
 * attempt failed), before (nothing, and the slot came before the schedule's last save, so it was
 * never due: see isDue), missed (nothing, and the slot is over 2 hours old), pending.
 */
function slotHistory({ now, schedule, publications = [], attempts = [], days = 14 }) {
  if (!schedule.setId) return [];
  const revised = schedule.revisedAt ? Date.parse(schedule.revisedAt) : null;
  const from = new Date(now.getTime() - days * 86_400_000);
  const slots = slotsBetween(from, now, schedule.days, schedule.time);
  return slots.map((slot, i) => {
    const end = i + 1 < slots.length ? slots[i + 1].getTime() : Infinity;
    const pub = publications
      .filter((p) => countsForSchedule(p, schedule, now))
      .filter((p) => {
        const at = Date.parse(p.snapshotAt);
        return at >= slot.getTime() && at < end;
      })
      .sort((a, b) => Date.parse(b.snapshotAt) - Date.parse(a.snapshotAt))[0];
    const key = slot.toISOString();
    if (pub)
      return {
        slot: key,
        status: pub.omissions?.length ? "omissions" : "ok",
        jobId: pub.jobId,
        degraded: Boolean(pub.degraded),
      };
    const attempt = attempts
      .filter((a) => a.slot === key && a.setId === schedule.setId)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    if (attempt && attempt.exitCode !== 0 && attempt.exitCode !== 2)
      return { slot: key, status: "failed", exitCode: attempt.exitCode };
    if (revised !== null && slot.getTime() < revised) return { slot: key, status: "before" };
    return {
      slot: key,
      status: now.getTime() - slot.getTime() > 2 * 3600_000 ? "missed" : "pending",
    };
  });
}

// ---------------------------------------------------------------------------------------------- //
// The Windows task
// ---------------------------------------------------------------------------------------------- //

const xmlText = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const unXml = (s) =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
const p2 = (n) => String(n).padStart(2, "0");

/** A local date-time without an offset, so Windows keeps it in local time across DST. */
function localBoundary(date, time) {
  return `${date.getFullYear()}-${p2(date.getMonth() + 1)}-${p2(date.getDate())}T${time}:00`;
}

/**
 * The task definition. `o`: { sid, command, schedule, uri, startDate }. Every trigger is bound to
 * the user's SID; Windows exports trigger users as DOMAIN\name, which verifyTaskXml accepts.
 */
function renderTaskXml(o) {
  const dayTags = XML_DAYS.filter((_, i) => o.schedule.days.includes(DAYS[i])).map(
    (d) => `          <${d} />`
  );
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Source>${xmlText(TASK_SOURCE)}</Source>`,
    `    <Author>${xmlText(TASK_AUTHOR)}</Author>`,
    `    <Description>${xmlText(TASK_DESCRIPTION)}</Description>`,
    `    <Documentation>${xmlText(TASK_DOCUMENTATION)}</Documentation>`,
    `    <URI>${xmlText(o.uri)}</URI>`,
    "  </RegistrationInfo>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${xmlText(o.sid)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    `    <ExecutionTimeLimit>${TASK_LIMIT}</ExecutionTimeLimit>`,
    `    <Priority>${TASK_PRIORITY}</Priority>`,
    "  </Settings>",
    "  <Triggers>",
    "    <CalendarTrigger>",
    `      <StartBoundary>${localBoundary(o.startDate, o.schedule.time)}</StartBoundary>`,
    "      <ScheduleByWeek>",
    "        <DaysOfWeek>",
    ...dayTags,
    "        </DaysOfWeek>",
    "        <WeeksInterval>1</WeeksInterval>",
    "      </ScheduleByWeek>",
    "    </CalendarTrigger>",
    "    <LogonTrigger>",
    `      <UserId>${xmlText(o.sid)}</UserId>`,
    `      <Delay>${TRIGGER_DELAY}</Delay>`,
    "    </LogonTrigger>",
    "    <SessionStateChangeTrigger>",
    "      <StateChange>SessionUnlock</StateChange>",
    `      <UserId>${xmlText(o.sid)}</UserId>`,
    `      <Delay>${TRIGGER_DELAY}</Delay>`,
    "    </SessionStateChangeTrigger>",
    "  </Triggers>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlText(o.command)}</Command>`,
    `      <Arguments>${xmlText(taskArguments())}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
  ].join("\r\n");
}

function tagValues(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "g"))].map((m) =>
    unXml(m[1])
  );
}

function blocks(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map(
    (m) => m[1]
  );
}

/** The user Windows bound a principal or trigger to: the SID, or the DOMAIN\name it exports. */
function isUser(value, want) {
  if (value === undefined) return false;
  const v = value.toLowerCase();
  return v === want.sid.toLowerCase() || (want.account && v === want.account.toLowerCase());
}

/** Who a registered task belongs to: the principal's UserId (SID or DOMAIN\name), or null. */
function taskOwner(xml) {
  const [principal] = blocks(xml, "Principal");
  return principal ? (tagValues(principal, "UserId")[0] ?? null) : null;
}

/**
 * What differs between a registered task's XML (Export-ScheduledTask) and the definition we
 * meant; [] when it matches. `want`: { sid, account, command, schedule, uri }.
 */
function verifyTaskXml(xml, want) {
  const problems = [];
  const one = (tag, expected, label = tag) => {
    const got = tagValues(xml, tag);
    if (got.length !== 1 || got[0] !== expected) {
      problems.push(
        `${label}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(got.length === 1 ? got[0] : got)}`
      );
    }
  };

  one("Source", TASK_SOURCE);
  one("Author", TASK_AUTHOR);
  one("Description", TASK_DESCRIPTION);
  one("Documentation", TASK_DOCUMENTATION);
  one("URI", want.uri);
  one("Command", want.command);
  one("Arguments", taskArguments());
  if ((xml.match(/<Exec>/g) ?? []).length !== 1) problems.push("Actions: expected one program");
  if (tagValues(xml, "WorkingDirectory").length) problems.push("WorkingDirectory: unexpected");

  const [principal] = blocks(xml, "Principal");
  if (!principal) problems.push("Principal: missing");
  else {
    if (!isUser(tagValues(principal, "UserId")[0], want)) problems.push("Principal: another user");
    if (tagValues(principal, "LogonType")[0] !== "InteractiveToken")
      problems.push("LogonType: expected InteractiveToken (runs only while you're signed in)");
    const level = tagValues(principal, "RunLevel");
    if (level.length && level[0] !== "LeastPrivilege") problems.push("RunLevel: elevated");
  }

  one("MultipleInstancesPolicy", "IgnoreNew");
  one("DisallowStartIfOnBatteries", "false");
  one("StopIfGoingOnBatteries", "false");
  one("StartWhenAvailable", "true");
  one("ExecutionTimeLimit", TASK_LIMIT);
  one("Priority", TASK_PRIORITY);
  const enabled = tagValues(xml, "Enabled");
  if (enabled.some((v) => v !== "true")) problems.push("Enabled: the task or a trigger is off");

  const calendars = blocks(xml, "CalendarTrigger");
  if (calendars.length !== 1) problems.push("Triggers: expected one weekly schedule");
  else {
    const cal = calendars[0];
    const start = tagValues(cal, "StartBoundary")[0] ?? "";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(start))
      problems.push(
        `StartBoundary: expected local time without an offset, found ${JSON.stringify(start)}`
      );
    else if (start.slice(11, 16) !== want.schedule.time)
      problems.push(`Time: expected ${want.schedule.time}, found ${start.slice(11, 16)}`);
    const [byWeek] = blocks(cal, "ScheduleByWeek");
    if (!byWeek) problems.push("Schedule: expected a weekly schedule");
    else {
      if (tagValues(byWeek, "WeeksInterval")[0] !== "1") problems.push("WeeksInterval: expected 1");
      const [dow] = blocks(byWeek, "DaysOfWeek");
      const got = XML_DAYS.filter((d) => new RegExp(`<${d}\\s*/>`).test(dow ?? "")).map(
        (d) => DAYS[XML_DAYS.indexOf(d)]
      );
      const wanted = DAYS.filter((d) => want.schedule.days.includes(d));
      if (got.join(",") !== wanted.join(","))
        problems.push(`Days: expected ${wanted.join(",")}, found ${got.join(",") || "none"}`);
    }
    if (tagValues(cal, "EndBoundary").length) problems.push("EndBoundary: the schedule ends");
  }

  const logon = blocks(xml, "LogonTrigger");
  if (logon.length !== 1 || !isUser(tagValues(logon[0], "UserId")[0], want)) {
    problems.push("Triggers: expected one at-sign-in trigger for you");
  } else if (tagValues(logon[0], "Delay")[0] !== TRIGGER_DELAY) {
    problems.push(`Sign-in delay: expected ${TRIGGER_DELAY}`);
  }
  const unlock = blocks(xml, "SessionStateChangeTrigger");
  if (
    unlock.length !== 1 ||
    tagValues(unlock[0], "StateChange")[0] !== "SessionUnlock" ||
    !isUser(tagValues(unlock[0], "UserId")[0], want)
  ) {
    problems.push("Triggers: expected one at-unlock trigger for you");
  } else if (tagValues(unlock[0], "Delay")[0] !== TRIGGER_DELAY) {
    problems.push(`Unlock delay: expected ${TRIGGER_DELAY}`);
  }
  if (/<(BootTrigger|TimeTrigger|IdleTrigger|EventTrigger|RegistrationTrigger)\b/.test(xml))
    problems.push("Triggers: unexpected extra trigger");
  return problems;
}

module.exports = {
  DAYS,
  SCHEDULE_CATEGORIES,
  DEFAULT_SCHEDULE,
  ENV_KEYS,
  TASK_PATH,
  TASK_SOURCE,
  CLIENT_MAX_WAIT_SEC,
  RETRY_AFTER_FAILURE_MS,
  FUTURE_TOLERANCE_MS,
  newSetId,
  taskName,
  taskArguments,
  normalizeSchedule,
  scheduleFromEnv,
  scheduleToEnv,
  wallClockInstant,
  lastSlotAtOrBefore,
  nextSlotAfter,
  slotsBetween,
  sameFolder,
  countsForSchedule,
  coveringPublication,
  isDue,
  slotHistory,
  renderTaskXml,
  verifyTaskXml,
  taskOwner,
};
