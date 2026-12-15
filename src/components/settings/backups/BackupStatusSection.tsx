import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui/button";
import { FolderOpen } from "../../icons";
import { formatBytes } from "../../../utils/formatBytes";
import { formatAgo, formatLocalDateTime } from "../buildInfoFormat";
import type { BackupReceipt } from "../../../types/backup";
import type { BackupStateHook } from "./useBackupState";
import { archiveFolder, lastGoodReceipt, madeABackup } from "./backupFormat";
import { BackupSectionTitle } from "./backupParts";
import { useBackupErrorText } from "./useBackupText";

const DOT: Record<string, string> = {
  complete: "bg-success",
  omissions: "bg-warning",
  busy: "bg-muted-foreground/60",
  cancelled: "bg-muted-foreground/60",
};

function secondsSince(iso: string, now: number) {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : (now - at) / 1000;
}

/** The last good backup, and the latest runs (from main's receipts). */
export default function BackupStatusSection({ backup }: { backup: BackupStateHook }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const errorText = useBackupErrorText();
  const [now, setNow] = useState(() => Date.now());

  // Relative times tick at most once a minute.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const receipts = backup.state?.receipts ?? [];
  const good = lastGoodReceipt(receipts);
  const latest = receipts[0] ?? null;
  const latestFailed = latest && !madeABackup(latest) && latest !== good ? latest : null;

  const show = (archive?: string) => {
    if (archive) void window.electronAPI?.backupShowInFolder?.(archive);
  };

  const outcomeText = (receipt: BackupReceipt) =>
    t(`settingsPage.backups.outcome.${receipt.outcome}`, {
      count: receipt.omissions ?? 0,
      defaultValue: receipt.outcome,
    });

  return (
    <div data-setting-id="backups.status" data-backups-section="status">
      <BackupSectionTitle title={t("settingsPage.backups.status.title")} />
      {backup.unavailable ? (
        <p className="text-xs text-warning" data-backups-status="unavailable">
          {t("settingsPage.backups.status.unavailable")}
        </p>
      ) : !backup.state ? (
        <p className="text-xs text-muted-foreground">{t("settingsPage.backups.status.loading")}</p>
      ) : (
        <div className="space-y-3">
          {good ? (
            <div
              data-backups-status="last"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/70 bg-surface-1/60 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p
                  className="text-sm font-medium text-foreground"
                  title={formatLocalDateTime(good.finishedAt, locale) ?? undefined}
                >
                  {t("settingsPage.backups.status.last", {
                    ago: formatAgo(secondsSince(good.finishedAt, now), locale),
                    size: formatBytes(good.size ?? 0, 1),
                  })}
                </p>
                <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {archiveFolder(good.archive)}
                </p>
                {good.outcome === "omissions" && (
                  <p className="mt-0.5 text-xs text-warning">{outcomeText(good)}</p>
                )}
              </div>
              <Button variant="outline" size="sm" onClick={() => show(good.archive)}>
                <FolderOpen className="me-1.5 size-3.5" />
                {t("settingsPage.backups.showInFolder")}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground" data-backups-status="none">
              {t("settingsPage.backups.status.none")}
            </p>
          )}

          {latestFailed && (
            <p data-backups-status="latestFailed" className="text-xs text-destructive">
              {t("settingsPage.backups.status.latestFailed", {
                ago: formatAgo(secondsSince(latestFailed.finishedAt, now), locale),
                outcome: outcomeText(latestFailed),
                reason: errorText(latestFailed.error),
              })}
            </p>
          )}

          {receipts.length > 0 && (
            <div>
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("settingsPage.backups.status.recent")}
              </p>
              <ul className="space-y-1" data-backups-runs>
                {receipts.map((receipt) => (
                  <li
                    key={receipt.id}
                    data-backups-run={receipt.outcome}
                    className="flex items-center gap-2 text-xs text-muted-foreground"
                  >
                    <span
                      aria-hidden="true"
                      className={`size-2 shrink-0 rounded-full ${DOT[receipt.outcome] ?? "bg-destructive"}`}
                    />
                    <span className="tabular-nums text-foreground">
                      {formatLocalDateTime(receipt.finishedAt, locale)}
                    </span>
                    <span>{outcomeText(receipt)}</span>
                    {typeof receipt.size === "number" && madeABackup(receipt) && (
                      <span className="tabular-nums">{formatBytes(receipt.size, 1)}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
