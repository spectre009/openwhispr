// Whether the nightly backup is falling behind, for the tray, the Backups nav item and a daily
// notification. Computed from the publication inventory (any set, as long as it has at least the
// schedule's categories) and the task's attempts, so a quiet task that never runs is noticed too.
//
// Overdue when the newest such backup (or, without one, the moment the nightly was turned on) is
// older than 3 days, or than the longest gap between the chosen days plus a day for a sparse
// schedule (Sundays only: 8 days). At most one notification a calendar day while overdue.

const fs = require("fs");
const path = require("path");
const { DAYS } = require("./schedule");

const DAY_MS = 86_400_000;
const CHECK_EVERY_MS = 60 * 60 * 1000;

/** The longest wait, in days, between two scheduled days (7 for one day a week). */
function longestGapDays(days) {
  const idx = DAYS.map((d, i) => (days.includes(d) ? i : -1)).filter((i) => i >= 0);
  if (idx.length === 0) return 7;
  let gap = 0;
  for (let i = 0; i < idx.length; i++) {
    const next = i + 1 < idx.length ? idx[i + 1] : idx[0] + 7;
    gap = Math.max(gap, next - idx[i]);
  }
  return gap;
}

/** The health of the nightly backup at `now` (pure). */
function evaluateHealth({ now, schedule, publications = [], attempts = [] }) {
  if (!schedule.enabled) return { enabled: false, overdue: false };
  const thresholdDays = Math.max(3, longestGapDays(schedule.days) + 1);
  const good = publications
    .filter((p) => schedule.categories.every((c) => p.categories?.includes(c)))
    .map((p) => Date.parse(p.snapshotAt))
    .filter((t) => Number.isFinite(t) && t <= now.getTime() + DAY_MS)
    .sort((a, b) => b - a)[0];
  const since = good ?? (schedule.revisedAt ? Date.parse(schedule.revisedAt) : now.getTime());
  const ageMs = Math.max(0, now.getTime() - since);
  const failure = attempts
    .filter((a) => a.setId === schedule.setId && a.exitCode !== 0 && a.exitCode !== 2)
    .filter((a) => !good || Date.parse(a.at) > good)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return {
    enabled: true,
    overdue: ageMs > thresholdDays * DAY_MS,
    lastGoodAt: good ? new Date(good).toISOString() : null,
    days: Math.floor(ageMs / DAY_MS),
    thresholdDays,
    lastFailure: failure ? { exitCode: failure.exitCode, at: failure.at } : null,
  };
}

const localDay = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

function createBackupHealth({
  userData,
  readSchedule,
  inventory,
  onChange = () => {},
  notify = () => {},
  now = () => new Date(),
  log = () => {},
}) {
  const stateFile = path.join(userData, "backups", "health.json");
  let current = { enabled: false, overdue: false };
  let timer = null;

  const lastNotified = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8")).notifiedOn ?? null;
    } catch {
      return null;
    }
  };
  const markNotified = (day) => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ notifiedOn: day }));
    } catch {}
  };

  function refresh() {
    let next;
    try {
      next = evaluateHealth({
        now: now(),
        schedule: readSchedule(),
        publications: inventory.publications(),
        attempts: inventory.attempts(),
      });
    } catch {
      return current;
    }
    const changed =
      next.overdue !== current.overdue ||
      next.days !== current.days ||
      next.enabled !== current.enabled ||
      next.lastGoodAt !== current.lastGoodAt;
    current = next;
    if (changed) {
      if (next.overdue)
        log("Backups are overdue", {
          days: next.days,
          exitCode: next.lastFailure?.exitCode ?? null,
        });
      onChange(next);
    }
    if (next.overdue) {
      const today = localDay(now());
      if (lastNotified() !== today) {
        markNotified(today);
        notify(next);
      }
    }
    return next;
  }

  return {
    get: () => current,
    refresh,
    start() {
      refresh();
      if (!timer) {
        timer = setInterval(refresh, CHECK_EVERY_MS);
        timer.unref?.();
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createBackupHealth, evaluateHealth, longestGapDays };
