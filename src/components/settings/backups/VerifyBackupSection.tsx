import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui/button";
import { SettingsPanel, SettingsPanelRow } from "../../ui/SettingsSection";
import { ShieldCheck } from "../../icons";
import { formatBytes } from "../../../utils/formatBytes";
import { formatLocalDateTime } from "../buildInfoFormat";
import { formatCount } from "../storageFormat";
import type { BackupVerifyResult } from "../../../types/backup";
import { BACKUP_CATEGORIES, archiveFileName, progressFraction } from "./backupFormat";
import { BackupSectionTitle } from "./backupParts";
import { useBackupErrorText } from "./useBackupText";

/** Verify a backup: main opens the file dialog and checks every file against the manifest. */
export default function VerifyBackupSection() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const errorText = useBackupErrorText();
  const [checking, setChecking] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [result, setResult] = useState<BackupVerifyResult | null>(null);

  useEffect(() => {
    if (!checking) return;
    const off = window.electronAPI?.onBackupVerifyProgress?.(({ done, total }) => {
      const fraction = progressFraction(done, total);
      setPercent(fraction === null ? null : Math.floor(fraction * 100));
    });
    return () => off?.();
  }, [checking]);

  const verify = async () => {
    setChecking(true);
    setPercent(null);
    setResult(null);
    try {
      const next = await window.electronAPI?.backupVerify?.();
      if (next && !next.canceled) setResult(next);
    } catch {
      setResult({ ok: false, error: { code: "BACKUP_FAILED", message: "" } });
    } finally {
      setChecking(false);
    }
  };

  const included = (r: BackupVerifyResult) =>
    BACKUP_CATEGORIES.filter((c) => r.categories?.[c])
      .map((c) => t(`settingsPage.backups.categories.${c}.label`))
      .join(", ");

  return (
    <div data-setting-id="backups.verify" data-backups-section="verify">
      <BackupSectionTitle
        title={t("settingsPage.backups.verify.title")}
        description={t("settingsPage.backups.verify.description")}
      />
      <SettingsPanel>
        <SettingsPanelRow>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              {checking
                ? percent === null
                  ? t("settingsPage.backups.verify.checking")
                  : t("settingsPage.backups.verify.checkingPercent", { percent })
                : t("settingsPage.backups.verify.hint")}
            </p>
            <Button variant="outline" size="sm" disabled={checking} onClick={verify}>
              <ShieldCheck className="me-1.5 size-3.5" />
              {t("settingsPage.backups.verify.choose")}
            </Button>
          </div>
          {result && (
            <div data-backups-verify={result.ok ? "ok" : "failed"} className="mt-3 space-y-0.5">
              <p className="truncate font-mono text-[11px] text-muted-foreground">
                {archiveFileName(result.file)}
              </p>
              {result.ok ? (
                <>
                  <p className="text-xs text-success">
                    {t("settingsPage.backups.verify.ok", {
                      count: result.members ?? 0,
                      size: formatBytes(result.bytes ?? 0, 1),
                    })}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("settingsPage.backups.verify.made", {
                      when: formatLocalDateTime(result.createdAt, locale) ?? "?",
                      computer: result.computer ?? "?",
                      version: result.appVersion ?? "?",
                    })}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t("settingsPage.backups.verify.contains", { list: included(result) })}
                    {typeof result.rowCounts?.transcriptions === "number" &&
                      ` · ${t("settingsPage.backups.verify.dictations", {
                        count: result.rowCounts.transcriptions,
                      })}`}
                  </p>
                  {!result.complete && (
                    <p className="text-xs text-warning">
                      {t("settingsPage.backups.verify.incomplete", {
                        count: result.omissions ?? 0,
                      })}
                    </p>
                  )}
                </>
              ) : (
                <p className="text-xs text-destructive">
                  {t("settingsPage.backups.verify.failed", { reason: errorText(result.error) })}
                </p>
              )}
            </div>
          )}
        </SettingsPanelRow>
      </SettingsPanel>
    </div>
  );
}
