import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui/button";
import { SettingsPanel, SettingsPanelRow } from "../../ui/SettingsSection";
import { Check, Copy } from "../../icons";

const quote = (value: string) => (/\s/.test(value) ? `"${value}"` : value);

/** Command line: the installed openwhispr-data path with Copy, and example commands. */
export default function CommandLineSection({
  cliPath,
  destination,
}: {
  cliPath: string | null;
  destination: string | null;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const exe = cliPath ? quote(cliPath) : "npm run openwhispr-data --";
  const folder = destination ? quote(destination) : "D:\\Backups";
  const examples = [
    `${exe} export --to ${folder}`,
    `${exe} verify ${folder}\\OpenWhispr-backup_….zip`,
    `${exe} list ${folder} --verify`,
  ];

  const copy = async () => {
    if (!cliPath) return;
    const result = await window.electronAPI?.writeClipboard?.(cliPath);
    if (result === undefined || result?.success !== false) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div data-setting-id="backups.commandLine" data-backups-section="commandLine">
      <div className="mb-3">
        <h3 className="text-xs font-semibold tracking-tight text-foreground">
          {t("settingsPage.backups.commandLine.title")}
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground/80">
          {t("settingsPage.backups.commandLine.description")}
        </p>
      </div>
      <SettingsPanel>
        <SettingsPanelRow>
          {cliPath ? (
            <div className="flex items-center gap-2">
              <code
                data-backups-cli-path
                className="min-w-0 flex-1 truncate rounded bg-surface-2/60 px-2 py-1 font-mono text-[11px] text-foreground"
              >
                {cliPath}
              </code>
              <Button variant="outline" size="sm" onClick={copy}>
                {copied ? (
                  <Check className="me-1.5 size-3.5" />
                ) : (
                  <Copy className="me-1.5 size-3.5" />
                )}
                {copied ? t("settingsPage.backups.commandLine.copied") : t("common.copy")}
              </Button>
            </div>
          ) : (
            <p data-backups-cli-path="none" className="text-xs text-muted-foreground">
              {t("settingsPage.backups.commandLine.fromSource")}
            </p>
          )}
          <pre className="mt-3 overflow-x-auto rounded bg-surface-2/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground">
            {examples.join("\n")}
          </pre>
          <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
            {t("settingsPage.backups.commandLine.exitCodes")}
          </p>
        </SettingsPanelRow>
      </SettingsPanel>
    </div>
  );
}
