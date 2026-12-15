import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { SettingsPanel, SettingsPanelRow } from "../../ui/SettingsSection";
import { Toggle } from "../../ui/toggle";
import { formatBytes } from "../../../utils/formatBytes";
import { formatLocalDateTime } from "../buildInfoFormat";
import type { BackupDay, BackupHealth, BackupSlot } from "../../../types/backup";
import type { BackupStateHook } from "./useBackupState";
import type { BackupScheduleHook } from "./useBackupSchedule";
import { BackupSectionTitle } from "./backupParts";
import {
  DAY_ORDER,
  PRESET_DAYS,
  QUICK_TIMES,
  SCHEDULE_CATEGORIES,
  TASK_STATUS_TONE,
  dayLabels,
  dayPreset,
  draftChanged,
  draftFrom,
  draftProblem,
  draftToInput,
  lastResultKey,
  retentionEstimate,
  taskStatus,
  toggleDay,
  toggleScheduleCategory,
  type ScheduleDraft,
} from "./scheduleFormat";

const NUMBER_CLASS =
  "h-8 w-16 rounded border border-border/70 bg-surface-1/80 px-2 text-xs tabular-nums text-foreground shadow-sm focus:outline-none focus:ring-2 focus:ring-ring/30";
const TONE_CLASS = {
  ok: "border-success/40 text-success",
  warn: "border-warning/50 text-warning",
  bad: "border-destructive/50 text-destructive",
  muted: "border-border text-muted-foreground",
};
const SLOT_CLASS: Record<BackupSlot["status"], string> = {
  ok: "bg-success",
  omissions: "bg-warning",
  failed: "bg-destructive",
  missed: "bg-destructive/50",
  before: "border border-border bg-transparent",
  pending: "bg-muted-foreground/30",
};

function Chip({
  on,
  onClick,
  disabled,
  children,
  label,
}: {
  on: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`h-7 rounded-full border px-2.5 text-xs transition-colors disabled:opacity-50 ${
        on
          ? "border-primary/60 bg-primary/10 text-foreground"
          : "border-border/70 text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function Field({
  label,
  "data-setting-id": settingId,
  children,
}: {
  label: string;
  "data-setting-id"?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting-id={settingId}
      className="grid grid-cols-1 gap-1.5 sm:grid-cols-[7.5rem_1fr] sm:items-start sm:gap-3"
    >
      <p className="pt-1.5 text-xs font-medium text-foreground">{label}</p>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function Section({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div data-setting-id="backups.nightly" data-backups-section="nightly">
      <BackupSectionTitle
        title={t("settingsPage.backups.nightly.title")}
        description={t("settingsPage.backups.nightly.description")}
      />
      {children}
    </div>
  );
}

/**
 * Nightly backup: when (days, time), what, where, how many to keep and the size cap, saved as one
 * Windows task. Save registers the task, reads it back and checks it; the card shows Windows'
 * state, the last 14 days' slots and whether backups are overdue. Run now runs the saved schedule.
 */
export default function NightlyBackupSection({
  schedule,
  backup,
  health,
}: {
  schedule: BackupScheduleHook;
  backup: BackupStateHook;
  health: BackupHealth | null;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const k = (key: string, opts?: Record<string, unknown>) =>
    String(t(`settingsPage.backups.nightly.${key}`, opts as never));
  const state = schedule.state;
  const saved = state?.schedule ?? null;
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [customTime, setCustomTime] = useState(false);
  const savedKey = useRef<string>("");

  // A fresh read (or another window's save) replaces the draft unless it holds edits.
  useEffect(() => {
    if (!saved) return;
    const key = JSON.stringify(saved);
    if (key === savedKey.current) return;
    setDraft((prev) => {
      const previousSaved = savedKey.current ? JSON.parse(savedKey.current) : null;
      const pristine = !prev || !previousSaved || !draftChanged(prev, previousSaved);
      return pristine ? draftFrom(saved) : prev;
    });
    savedKey.current = key;
  }, [saved]);

  const labels = useMemo(() => dayLabels(locale), [locale]);
  const running = Boolean(backup.state?.running || backup.progress);

  if (state && !state.available) {
    return (
      <Section>
        <p className="text-xs text-muted-foreground" data-backups-nightly="unavailable">
          {k(`unavailable.${state.reason === "development" ? "development" : "unsupported"}`)}
        </p>
      </Section>
    );
  }
  if (!state || !saved || !draft) {
    return (
      <Section>
        <p className="text-xs text-muted-foreground">
          {schedule.failed ? k("failed") : t("settingsPage.backups.status.loading")}
        </p>
      </Section>
    );
  }

  const set = (patch: Partial<ScheduleDraft>) => {
    setMessage(null);
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };
  const changed = draftChanged(draft, saved);
  const problem = draftProblem(draft);
  const estimate = retentionEstimate(draft, state.set?.newestBytes ?? null);
  const status = taskStatus(state, saved.enabled);
  const task = state.task;
  const preset = dayPreset(draft.days);
  const isQuickTime = QUICK_TIMES.includes(draft.time);
  const dest = state.destination;
  const destChanged = draft.destination !== saved.destination;

  const chooseFolder = async () => {
    const result = await window.electronAPI?.backupScheduleChooseDestination?.(
      draft.destination || undefined
    );
    if (result?.success && result.destination) set({ destination: result.destination });
  };

  const save = async () => {
    if (problem || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const result = await schedule.save(draftToInput(draft));
      if (result.success) {
        if (result.state?.schedule) setDraft(draftFrom(result.state.schedule));
        setMessage({ tone: "ok", text: k(draft.enabled ? "saved" : "savedOff") });
      } else {
        const known = t(`settingsPage.backups.nightly.errors.${result.code}`, {
          defaultValue: "",
        });
        setMessage({
          tone: "bad",
          text: known || t("settingsPage.backups.errors.generic", { code: result.code ?? "?" }),
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    setMessage(null);
    const result = await window.electronAPI?.backupScheduleRunNow?.();
    if (result?.started) {
      backup.trackJob(result.jobId);
      setMessage({ tone: "ok", text: k("runStarted") });
      await backup.refresh();
    } else {
      setMessage({
        tone: "bad",
        text: result?.busy
          ? t("settingsPage.backups.errors.BACKUP_RUNNING")
          : t(`settingsPage.backups.errors.${result?.error?.code}`, {
              defaultValue: t("settingsPage.backups.errors.generic", {
                code: result?.error?.code ?? "?",
              }),
            }),
      });
    }
  };

  const resultText = (code: number | null | undefined) => {
    const key = lastResultKey(code);
    return key ? k(`task.result.${key}`, { code }) : "";
  };

  return (
    <Section>
      {health?.enabled && health.overdue && (
        <div
          data-backups-nightly="overdue"
          className="mb-3 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-xs text-foreground"
        >
          <p className="font-medium">
            {health.lastGoodAt ? k("overdue", { count: health.days ?? 0 }) : k("overdueNever")}
          </p>
          {health.lastFailure && (
            <p className="mt-0.5 text-muted-foreground">
              {k("lastFailure", { result: resultText(health.lastFailure.exitCode) })}
            </p>
          )}
        </div>
      )}
      <SettingsPanel>
        <SettingsPanelRow>
          <div className="flex items-start gap-3">
            <Toggle
              checked={draft.enabled}
              onChange={(on) => set({ enabled: on })}
              ariaLabel={k("enabled.label")}
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">{k("enabled.label")}</p>
              <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                {k("enabled.description")}
              </p>
            </div>
            <span
              data-backups-task-status={status}
              className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] ${TONE_CLASS[TASK_STATUS_TONE[status]]}`}
            >
              {k(`task.status.${status}`)}
            </span>
          </div>
        </SettingsPanelRow>

        <SettingsPanelRow>
          <div className="space-y-3">
            <Field label={k("days.label")} data-setting-id="backups.nightly.days">
              <div className="flex flex-wrap items-center gap-1.5">
                {DAY_ORDER.map((day: BackupDay) => (
                  <Chip
                    key={day}
                    on={draft.days.includes(day)}
                    onClick={() =>
                      set({ days: toggleDay(draft.days, day, !draft.days.includes(day)) })
                    }
                  >
                    {labels[day]}
                  </Chip>
                ))}
                {(["weekdays", "everyDay"] as const).map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => set({ days: [...PRESET_DAYS[name]] })}
                    className={`ms-1 text-[11px] underline-offset-2 hover:underline ${
                      preset === name ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {k(`days.${name}`)}
                  </button>
                ))}
              </div>
            </Field>

            <Field label={k("time.label")} data-setting-id="backups.nightly.time">
              <div className="flex flex-wrap items-center gap-1.5">
                {QUICK_TIMES.map((time) => (
                  <Chip
                    key={time}
                    on={draft.time === time && !customTime}
                    onClick={() => {
                      setCustomTime(false);
                      set({ time });
                    }}
                  >
                    {time}
                  </Chip>
                ))}
                {customTime || !isQuickTime ? (
                  <input
                    dir="ltr"
                    type="time"
                    aria-label={k("time.other")}
                    value={draft.time}
                    onChange={(event) => set({ time: event.target.value })}
                    className={`${NUMBER_CLASS} w-24`}
                  />
                ) : (
                  <Chip on={false} onClick={() => setCustomTime(true)}>
                    {k("time.other")}
                  </Chip>
                )}
              </div>
            </Field>

            <Field
              label={t("settingsPage.backups.categories.title")}
              data-setting-id="backups.nightly.categories"
            >
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {SCHEDULE_CATEGORIES.map((category) => (
                  <Checkbox
                    key={category}
                    checked={draft.categories.includes(category)}
                    onChange={(on) =>
                      set({ categories: toggleScheduleCategory(draft.categories, category, on) })
                    }
                    className="text-xs"
                  >
                    {t(`settingsPage.backups.categories.${category}.label`)}
                  </Checkbox>
                ))}
              </div>
            </Field>

            <Field
              label={t("settingsPage.backups.destination.label")}
              data-setting-id="backups.nightly.destination"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  data-backups-nightly-destination
                  className="min-w-0 truncate font-mono text-xs text-foreground"
                >
                  {draft.destination || t("settingsPage.backups.destination.none")}
                </span>
                <Button variant="outline" size="sm" onClick={chooseFolder}>
                  {draft.destination
                    ? t("settingsPage.backups.destination.change")
                    : t("settingsPage.backups.destination.choose")}
                </Button>
              </div>
              {dest && !destChanged && (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {dest.exists
                    ? [
                        dest.disk?.diskName,
                        dest.freeBytes !== null
                          ? k("destination.free", { free: formatBytes(dest.freeBytes, 1) })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : null}
                </p>
              )}
              {dest && !destChanged && !dest.exists && (
                <p className="mt-1 text-xs text-warning" data-backups-nightly-warning="missing">
                  {k("destination.missing")}
                </p>
              )}
              {dest && !destChanged && dest.sameDiskAsData && (
                <p className="mt-1 text-xs text-warning" data-backups-nightly-warning="sameDisk">
                  {k("destination.sameDisk")}
                </p>
              )}
            </Field>

            <Field label={k("keep.label")} data-setting-id="backups.nightly.keep">
              <div className="flex flex-wrap items-center gap-3">
                {(["keepDaily", "keepWeekly", "keepMonthly"] as const).map((field) => (
                  <label
                    key={field}
                    className="flex items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <input
                      dir="ltr"
                      type="number"
                      min={0}
                      inputMode="numeric"
                      value={draft[field]}
                      onChange={(event) => set({ [field]: event.target.value })}
                      className={NUMBER_CLASS}
                    />
                    {k(`keep.${field}`)}
                  </label>
                ))}
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground" data-backups-nightly-keep>
                {estimate.bytes !== null
                  ? k("keep.summary", {
                      count: estimate.maxCount,
                      size: formatBytes(estimate.bytes, 1),
                    })
                  : k("keep.summaryNoSize", { count: estimate.maxCount })}
              </p>
            </Field>

            <Field label={k("cap.label")} data-setting-id="backups.nightly.cap">
              <div className="flex flex-wrap items-center gap-2">
                <Toggle
                  checked={draft.capOn}
                  onChange={(on) => set({ capOn: on })}
                  ariaLabel={k("cap.toggle")}
                />
                {draft.capOn && (
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input
                      dir="ltr"
                      type="number"
                      min={1}
                      step={1}
                      inputMode="decimal"
                      aria-label={k("cap.toggle")}
                      value={draft.capGb}
                      onChange={(event) => set({ capGb: event.target.value })}
                      className={`${NUMBER_CLASS} w-20`}
                    />
                    GB
                  </label>
                )}
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {!draft.capOn
                  ? k("cap.off")
                  : estimate.fits !== null
                    ? k("cap.fits", { count: estimate.fits })
                    : k("cap.noSize")}
              </p>
              {estimate.capTrims && (
                <p className="mt-1 text-xs text-warning" data-backups-nightly-warning="capTrims">
                  {k("cap.trims", { fits: estimate.fits, max: estimate.maxCount })}
                </p>
              )}
            </Field>

            <Field label={k("keys.label")}>
              <p className="pt-1.5 text-[11px] text-muted-foreground">{k("keys.body")}</p>
            </Field>

            <Field label={k("fails.label")}>
              <p className="pt-1.5 text-[11px] text-muted-foreground">
                {k("fails.body", { count: health?.thresholdDays ?? 3 })}
              </p>
            </Field>
          </div>
        </SettingsPanelRow>

        <SettingsPanelRow data-setting-id="backups.nightly.task">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5 text-xs">
              <p className="font-medium text-foreground">{k("task.label")}</p>
              {task?.uri && (
                <p className="font-mono text-[11px] text-muted-foreground">{task.uri}</p>
              )}
              {task?.exists && (
                <p className="text-[11px] text-muted-foreground" data-backups-task-runs>
                  {task.lastRunTime
                    ? k("task.lastRun", {
                        when: formatLocalDateTime(task.lastRunTime, locale),
                        result: resultText(task.lastTaskResult),
                      })
                    : k("task.never")}
                  {task.nextRunTime &&
                    ` · ${k("task.nextRun", { when: formatLocalDateTime(task.nextRunTime, locale) })}`}
                </p>
              )}
              {status === "outOfSync" && (
                <p className="text-[11px] text-warning">
                  {k("task.problems", { list: (task?.problems ?? []).join(", ") })}
                </p>
              )}
              {status !== "outOfSync" &&
                status !== "inSync" &&
                status !== "off" &&
                status !== "running" && (
                  <p className="text-[11px] text-warning">
                    {k(`task.hint.${status}`, { defaultValue: "" })}
                  </p>
                )}
            </div>
            {task?.available && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void window.electronAPI?.backupScheduleOpenTaskScheduler?.()}
              >
                {k("task.open")}
              </Button>
            )}
          </div>
          {saved.enabled && (state.history?.length ?? 0) > 0 && (
            <div className="mt-3">
              <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {k("history.label")}
              </p>
              <ul className="flex flex-wrap gap-1" data-backups-nightly-history>
                {(state.history ?? []).map((slot) => {
                  const text = `${formatLocalDateTime(slot.slot, locale)}: ${k(`history.status.${slot.status}`)}`;
                  return (
                    <li
                      key={slot.slot}
                      data-slot-status={slot.status}
                      title={text}
                      aria-label={text}
                      className={`size-3 rounded-sm ${SLOT_CLASS[slot.status]}`}
                    />
                  );
                })}
              </ul>
            </div>
          )}
        </SettingsPanelRow>

        <SettingsPanelRow>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p
              data-backups-nightly-message
              className={`min-w-0 flex-1 text-xs ${
                message?.tone === "bad"
                  ? "text-destructive"
                  : problem && changed
                    ? "text-warning"
                    : message
                      ? "text-success"
                      : "text-muted-foreground"
              }`}
            >
              {message?.text ??
                (problem && changed
                  ? k(`problem.${problem}`)
                  : changed
                    ? k("unsaved")
                    : state.nextSlot
                      ? k("next", { when: formatLocalDateTime(state.nextSlot, locale) })
                      : "")}
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!saved.enabled || changed || running}
                title={changed ? k("runNowHint") : undefined}
                onClick={runNow}
              >
                {k("runNow")}
              </Button>
              <Button size="sm" disabled={!changed || Boolean(problem) || saving} onClick={save}>
                {saving ? k("saving") : k("save")}
              </Button>
            </div>
          </div>
        </SettingsPanelRow>
      </SettingsPanel>
      {state.set && state.set.count > 0 && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {k("setSize", { count: state.set.count, size: formatBytes(state.set.bytes, 1) })}
        </p>
      )}
    </Section>
  );
}
