// Pure helpers for the Nightly card (NightlyBackupSection.tsx): the editable draft, what a save
// sends, the retention estimate and the size cap's fit, the task's state in one word, and the
// day labels in the UI language.

import type {
  BackupDay,
  BackupSchedule,
  BackupScheduleCategory,
  BackupScheduleInput,
  BackupScheduleState,
} from "../../../types/backup";

export const DAY_ORDER: BackupDay[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAYS: BackupDay[] = ["mon", "tue", "wed", "thu", "fri"];
export const SCHEDULE_CATEGORIES: BackupScheduleCategory[] = [
  "history",
  "settings",
  "recordings",
  "logs",
];
export const QUICK_TIMES = ["00:00", "01:00", "02:00", "03:00", "04:00"];
const GB = 1e9;

export interface ScheduleDraft {
  enabled: boolean;
  days: BackupDay[];
  time: string;
  destination: string;
  categories: BackupScheduleCategory[];
  keepDaily: string;
  keepWeekly: string;
  keepMonthly: string;
  capOn: boolean;
  capGb: string;
}

export function draftFrom(schedule: BackupSchedule): ScheduleDraft {
  return {
    enabled: schedule.enabled,
    days: DAY_ORDER.filter((d) => schedule.days.includes(d)),
    time: schedule.time,
    destination: schedule.destination,
    categories: SCHEDULE_CATEGORIES.filter((c) => schedule.categories.includes(c)),
    keepDaily: String(schedule.keepDaily),
    keepWeekly: String(schedule.keepWeekly),
    keepMonthly: String(schedule.keepMonthly),
    capOn: schedule.sizeCapGb !== null,
    capGb: schedule.sizeCapGb === null ? "25" : String(schedule.sizeCapGb),
  };
}

const keepValue = (text: string, max: number) => {
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
};

export type DraftProblem =
  "days" | "time" | "destination" | "categories" | "keep" | "keepTotal" | "cap";

/** Why the draft can't be saved, or null. */
export function draftProblem(draft: ScheduleDraft): DraftProblem | null {
  if (draft.days.length === 0) return "days";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return "time";
  if (draft.categories.length === 0) return "categories";
  const keep = [
    keepValue(draft.keepDaily, 366),
    keepValue(draft.keepWeekly, 260),
    keepValue(draft.keepMonthly, 120),
  ];
  if (keep.some((n) => n === null)) return "keep";
  if ((keep as number[]).reduce((a, b) => a + b, 0) === 0) return "keepTotal";
  if (draft.capOn) {
    const cap = Number(draft.capGb.trim());
    if (!Number.isFinite(cap) || cap < 1 || cap > 100_000) return "cap";
  }
  if (draft.enabled && !draft.destination) return "destination";
  return null;
}

/** What Save sends (main checks it again). */
export function draftToInput(draft: ScheduleDraft): BackupScheduleInput {
  return {
    enabled: draft.enabled,
    days: draft.days,
    time: draft.time,
    destination: draft.destination,
    categories: draft.categories,
    keepDaily: Number(draft.keepDaily),
    keepWeekly: Number(draft.keepWeekly),
    keepMonthly: Number(draft.keepMonthly),
    sizeCapGb: draft.capOn ? Math.round(Number(draft.capGb) * 10) / 10 : null,
  };
}

/** Whether the draft differs from what's saved. */
export function draftChanged(draft: ScheduleDraft, saved: BackupSchedule): boolean {
  const a = draftToInput(draft);
  return (
    a.enabled !== saved.enabled ||
    a.time !== saved.time ||
    a.destination !== saved.destination ||
    a.days.join() !== DAY_ORDER.filter((d) => saved.days.includes(d)).join() ||
    a.categories.join() !==
      SCHEDULE_CATEGORIES.filter((c) => saved.categories.includes(c)).join() ||
    a.keepDaily !== saved.keepDaily ||
    a.keepWeekly !== saved.keepWeekly ||
    a.keepMonthly !== saved.keepMonthly ||
    a.sizeCapGb !== saved.sizeCapGb
  );
}

/** Recordings go with History & notes, as Back up now does. */
export function toggleScheduleCategory(
  list: BackupScheduleCategory[],
  category: BackupScheduleCategory,
  on: boolean
): BackupScheduleCategory[] {
  const set = new Set(list);
  if (on) {
    set.add(category);
    if (category === "recordings") set.add("history");
  } else {
    set.delete(category);
    if (category === "history") set.delete("recordings");
  }
  return SCHEDULE_CATEGORIES.filter((c) => set.has(c));
}

export function toggleDay(days: BackupDay[], day: BackupDay, on: boolean): BackupDay[] {
  const set = new Set(days);
  if (on) set.add(day);
  else set.delete(day);
  return DAY_ORDER.filter((d) => set.has(d));
}

export function dayPreset(days: BackupDay[]): "everyDay" | "weekdays" | null {
  if (days.length === 7) return "everyDay";
  if (days.length === 5 && WEEKDAYS.every((d) => days.includes(d))) return "weekdays";
  return null;
}
export const PRESET_DAYS = { everyDay: DAY_ORDER, weekdays: WEEKDAYS };

/** "Mon".."Sun" in the UI language. */
export function dayLabels(locale: string): Record<BackupDay, string> {
  const format = new Intl.DateTimeFormat(locale || "en", { weekday: "short", timeZone: "UTC" });
  const sunday = Date.UTC(2026, 11, 13);
  const keys: BackupDay[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  return Object.fromEntries(
    keys.map((key, i) => [key, format.format(new Date(sunday + i * 86_400_000))])
  ) as Record<BackupDay, string>;
}

/**
 * The most backups the retention keeps (daily + weekly + monthly can overlap, so "up to"), their
 * size at the newest backup's size, and how many a size cap fits.
 */
export function retentionEstimate(draft: ScheduleDraft, newestBytes: number | null) {
  const n = (s: string) => (Number.isInteger(Number(s)) ? Math.max(0, Number(s)) : 0);
  const maxCount = n(draft.keepDaily) + n(draft.keepWeekly) + n(draft.keepMonthly);
  const bytes = newestBytes && newestBytes > 0 ? maxCount * newestBytes : null;
  const capBytes = draft.capOn && Number(draft.capGb) >= 1 ? Number(draft.capGb) * GB : null;
  const fits =
    capBytes !== null && newestBytes && newestBytes > 0
      ? Math.max(1, Math.floor(capBytes / newestBytes))
      : null;
  return { maxCount, bytes, fits, capTrims: fits !== null && fits < maxCount };
}

export type TaskStatus =
  | "unavailable"
  | "unreadable"
  | "off"
  | "missing"
  | "ownedByOther"
  | "presentWhileOff"
  | "outOfSync"
  | "running"
  | "disabled"
  | "inSync";

/** The task's state in one word, for its tag. */
export function taskStatus(state: BackupScheduleState | null, enabled: boolean): TaskStatus {
  const task = state?.task;
  if (!state?.available || !task?.available) return "unavailable";
  if (task.readable === false) return "unreadable";
  if (task.ownedByOther) return "ownedByOther";
  if (!task.exists) return enabled ? "missing" : "off";
  const problems = task.problems ?? [];
  if (problems.includes("present-while-off")) return "presentWhileOff";
  if (problems.length > 0) return "outOfSync";
  if (task.state === "Running") return "running";
  if (task.state === "Disabled") return "disabled";
  return "inSync";
}

export const TASK_STATUS_TONE: Record<TaskStatus, "ok" | "warn" | "bad" | "muted"> = {
  unavailable: "muted",
  unreadable: "warn",
  off: "muted",
  missing: "bad",
  ownedByOther: "bad",
  presentWhileOff: "warn",
  outOfSync: "warn",
  running: "ok",
  disabled: "warn",
  inSync: "ok",
};

/** Windows' Last Run Result: our exit codes, or Task Scheduler's own (0x41301 running…). */
export function lastResultKey(code: number | null | undefined): string | null {
  if (code === null || code === undefined) return null;
  if (code >= 0 && code <= 6) return `exit${code}`;
  if (code === 0x41301) return "running";
  if (code === 0x41303) return "never";
  return "other";
}
