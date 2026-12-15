import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Progress } from "../../ui/progress";
import { SettingsPanel, SettingsPanelRow } from "../../ui/SettingsSection";
import { Eye, EyeOff, FolderOpen } from "../../icons";
import { formatBytes } from "../../../utils/formatBytes";
import { formatCount } from "../storageFormat";
import type { StorageInventoryState } from "../useStorageInventory";
import type { BackupCategories, BackupCategory, BackupStartResult } from "../../../types/backup";
import type { BackupStateHook } from "./useBackupState";
import {
  BACKUP_CATEGORIES,
  DEFAULT_CATEGORIES,
  MIN_PASSPHRASE_LENGTH,
  archiveFileName,
  categoryFiles,
  categorySizes,
  estimateBytes,
  modelsBytes,
  omissionEntries,
  progressFraction,
  sameDataDrive,
  startBlocker,
  toggleCategory,
} from "./backupFormat";
import { BackupSectionTitle } from "./backupParts";
import { useBackupErrorText, useOmissionText } from "./useBackupText";

const INPUT_CLASS =
  "h-8 w-full rounded border border-border/70 bg-surface-1/80 px-2.5 text-xs text-foreground shadow-sm focus:outline-none focus:ring-2 focus:ring-ring/30";

/**
 * Back up now: the categories with their sizes (from Storage's inventory), the folder, the keys
 * passphrase, Create backup, then the running job's progress (with Cancel) and its result.
 */
export default function BackupNowSection({
  backup,
  inventory,
}: {
  backup: BackupStateHook;
  inventory: StorageInventoryState;
}) {
  const { t } = useTranslation();
  const errorText = useBackupErrorText();
  const omissionText = useOmissionText();
  const [categories, setCategories] = useState<BackupCategories>(DEFAULT_CATEGORIES);
  const [passphrase, setPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [startError, setStartError] = useState<BackupStartResult["error"] | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const state = backup.state;
  const destination = state?.destination ?? null;
  const running = state?.running ?? null;
  const progress = backup.progress ?? running;
  const isRunning = Boolean(running || backup.progress);
  const sizes = categorySizes(inventory.result);
  const estimate = estimateBytes(categories, sizes);
  const sameDrive = sameDataDrive(destination, state?.dataRoot);
  const blocker = startBlocker({ categories, destination, passphrase, running: isRunning });
  const counts = inventory.result?.database.counts ?? null;
  const recordings = categoryFiles(inventory.result, "recordings");
  const logs = categoryFiles(inventory.result, "logs");
  const models = modelsBytes(inventory.result);

  const describe = (category: BackupCategory) => {
    switch (category) {
      case "history":
        return counts
          ? t("settingsPage.backups.categories.history.descriptionCount", {
              count: counts.dictations,
            })
          : t("settingsPage.backups.categories.history.description");
      case "recordings":
        return recordings !== null
          ? t("settingsPage.backups.categories.recordings.descriptionCount", {
              count: recordings,
            })
          : t("settingsPage.backups.categories.recordings.description");
      case "logs":
        return logs !== null
          ? t("settingsPage.backups.categories.logs.descriptionCount", {
              count: logs,
            })
          : t("settingsPage.backups.categories.logs.description");
      default:
        return t(`settingsPage.backups.categories.${category}.description`);
    }
  };

  const chooseFolder = async () => {
    const result = await window.electronAPI?.backupChooseDestination?.();
    if (result?.success && result.destination) backup.setDestination(result.destination);
  };

  const create = async () => {
    if (blocker || !destination) return;
    setStartError(null);
    setStarting(true);
    try {
      const result = await window.electronAPI?.backupStart?.({
        categories,
        destination,
        ...(categories.keys ? { passphrase } : {}),
      });
      if (result?.started) {
        backup.trackJob(result.jobId);
        setPassphrase("");
        setShowPassphrase(false);
      } else {
        setStartError(
          result?.busy ? { code: "BACKUP_RUNNING" } : (result?.error ?? { code: "BACKUP_FAILED" })
        );
      }
      await backup.refresh();
    } catch {
      setStartError({ code: "BACKUP_FAILED" });
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    setCancelling(true);
    try {
      await window.electronAPI?.backupCancel?.(progress?.jobId);
    } finally {
      setCancelling(false);
    }
  };

  const finished = backup.finished;
  const fraction = progressFraction(progress?.done, progress?.total);
  const phase = progress?.phase ?? "starting";

  return (
    <div data-setting-id="backups.now" data-backups-section="now">
      <BackupSectionTitle
        title={t("settingsPage.backups.now.title")}
        description={t("settingsPage.backups.now.description")}
      />
      <SettingsPanel>
        <SettingsPanelRow data-setting-id="backups.categories">
          <div className="space-y-1">
            {BACKUP_CATEGORIES.map((category) => (
              <div key={category} data-backup-category={category} className="flex gap-3">
                <Checkbox
                  checked={categories[category]}
                  disabled={isRunning}
                  onChange={(on) => setCategories((prev) => toggleCategory(prev, category, on))}
                  className="flex-1 items-start text-xs"
                >
                  <span className="block min-w-0">
                    <span className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                      {t(`settingsPage.backups.categories.${category}.label`)}
                      {category === "keys" && (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          {t("settingsPage.backups.categories.keys.badge")}
                        </Badge>
                      )}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                      {describe(category)}
                    </span>
                  </span>
                </Checkbox>
                <span className="shrink-0 pt-1.5 text-xs font-semibold tabular-nums text-foreground">
                  {sizes[category] === null ? "…" : formatBytes(sizes[category] ?? 0, 1)}
                </span>
              </div>
            ))}
          </div>
          {categories.keys && (
            <div data-setting-id="backups.passphrase" className="mt-3 space-y-1 ps-7">
              <label className="block text-xs font-medium text-foreground" htmlFor="backup-pass">
                {t("settingsPage.backups.passphrase.label")}
              </label>
              <div className="flex max-w-sm items-center gap-2">
                <input
                  id="backup-pass"
                  dir="auto"
                  type={showPassphrase ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={passphrase}
                  disabled={isRunning}
                  placeholder={t("settingsPage.backups.passphrase.placeholder", {
                    min: MIN_PASSPHRASE_LENGTH,
                  })}
                  onChange={(event) => setPassphrase(event.target.value)}
                  className={INPUT_CLASS}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  aria-label={t(
                    showPassphrase
                      ? "settingsPage.backups.passphrase.hide"
                      : "settingsPage.backups.passphrase.show"
                  )}
                  aria-pressed={showPassphrase}
                  onClick={() => setShowPassphrase((value) => !value)}
                >
                  {showPassphrase ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </Button>
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {t("settingsPage.backups.passphrase.help")}
              </p>
            </div>
          )}
          {models !== null && models > 0 && (
            <p className="mt-3 text-[11px] leading-snug text-muted-foreground">
              {t("settingsPage.backups.notIncluded", { models: formatBytes(models, 1) })}
            </p>
          )}
        </SettingsPanelRow>

        <SettingsPanelRow data-setting-id="backups.destination">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">
                {t("settingsPage.backups.destination.label")}
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/80">
                {t("settingsPage.backups.destination.description")}
              </p>
              <p
                data-backups-destination
                className="mt-1.5 truncate font-mono text-xs text-foreground"
              >
                {destination ?? t("settingsPage.backups.destination.none")}
              </p>
              {sameDrive && (
                <p className="mt-1 text-xs text-warning" data-backups-warning="sameDrive">
                  {t("settingsPage.backups.destination.sameDrive", { drive: sameDrive })}
                </p>
              )}
            </div>
            <Button variant="outline" size="sm" disabled={isRunning} onClick={chooseFolder}>
              {destination
                ? t("settingsPage.backups.destination.change")
                : t("settingsPage.backups.destination.choose")}
            </Button>
          </div>
        </SettingsPanelRow>

        <SettingsPanelRow>
          {isRunning ? (
            <div data-backups-progress className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">
                  {t(`settingsPage.backups.progress.phase.${phase}`, { defaultValue: phase })}
                  {progress?.paused && (
                    <span className="ms-2 font-normal text-warning">
                      {t("settingsPage.backups.progress.paused")}
                    </span>
                  )}
                </p>
                <Button variant="outline" size="sm" disabled={cancelling} onClick={cancel}>
                  {cancelling
                    ? t("settingsPage.backups.progress.cancelling")
                    : t("settingsPage.backups.progress.cancel")}
                </Button>
              </div>
              <Progress value={fraction === null ? 5 : Math.round(fraction * 100)} />
              {fraction !== null && (
                <p className="text-[11px] tabular-nums text-muted-foreground">
                  {t("settingsPage.backups.progress.bytes", {
                    done: formatBytes(progress?.done ?? 0, 1),
                    total: formatBytes(progress?.total ?? 0, 1),
                  })}
                </p>
              )}
              {running && running.trigger !== "manual" && (
                <p className="text-[11px] text-muted-foreground">
                  {t(`settingsPage.backups.progress.trigger.${running.trigger}`, {
                    defaultValue: "",
                  })}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p data-backups-estimate className="text-xs text-muted-foreground">
                {estimate !== null && blocker !== "nothingSelected"
                  ? t("settingsPage.backups.estimate", { size: formatBytes(estimate, 1) })
                  : blocker
                    ? t(`settingsPage.backups.blocked.${blocker}`, { min: MIN_PASSPHRASE_LENGTH })
                    : ""}
              </p>
              <Button size="sm" disabled={Boolean(blocker) || starting} onClick={create}>
                {t("settingsPage.backups.create")}
              </Button>
            </div>
          )}
          {estimate !== null && blocker && blocker !== "nothingSelected" && !isRunning && (
            <p data-backups-blocked={blocker} className="mt-1 text-xs text-warning">
              {t(`settingsPage.backups.blocked.${blocker}`, { min: MIN_PASSPHRASE_LENGTH })}
            </p>
          )}
          {startError && (
            <p data-backups-error className="mt-2 text-xs text-destructive">
              {errorText(startError)}
            </p>
          )}
          {finished && !isRunning && (
            <div data-backups-result={finished.outcome} className="mt-3 space-y-1">
              {finished.outcome === "complete" || finished.outcome === "omissions" ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p
                      className={`text-xs ${finished.outcome === "complete" ? "text-success" : "text-warning"}`}
                    >
                      {t(`settingsPage.backups.result.${finished.outcome}`, {
                        name: archiveFileName(finished.archive),
                        size: formatBytes(finished.size ?? 0, 1),
                        count: finished.omissions ?? 0,
                      })}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        finished.archive &&
                        void window.electronAPI?.backupShowInFolder?.(finished.archive)
                      }
                    >
                      <FolderOpen className="me-1.5 size-3.5" />
                      {t("settingsPage.backups.showInFolder")}
                    </Button>
                  </div>
                  {omissionEntries(finished.omissionSummary).map((entry) => (
                    <p
                      key={`${entry.category}:${entry.reason}`}
                      className="text-[11px] text-muted-foreground"
                    >
                      {omissionText(entry.category, entry.reason, entry.count)}
                    </p>
                  ))}
                </>
              ) : (
                <p className="text-xs text-destructive">
                  {finished.outcome === "cancelled"
                    ? t("settingsPage.backups.result.cancelled")
                    : t("settingsPage.backups.result.failed", {
                        reason: errorText(finished.error),
                      })}
                </p>
              )}
            </div>
          )}
        </SettingsPanelRow>
      </SettingsPanel>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        <span className="font-semibold text-foreground">
          {t("settingsPage.backups.privacy.title")}
        </span>{" "}
        {t("settingsPage.backups.privacy.body")}
      </p>
    </div>
  );
}
