import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive } from "./icons";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/dialog";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { retentionPeriodLabel } from "./settings/storageFormat";
import type { RestoreBannerState } from "../types/backup";

/**
 * After `openwhispr-data restore`: what came back, what to reconnect, what this computer's
 * retention will delete once dismissed (it waits until then), Undo and Dismiss.
 */
export function RestoreBanner({ onOpenIntegrations }: { onOpenIntegrations?: () => void }) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<RestoreBannerState | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    window.electronAPI
      ?.restoreGetState?.()
      .then((next) => {
        if (live) setState(next ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const dismiss = useCallback(async () => {
    setBusy(true);
    const result = await window.electronAPI?.restoreDismiss?.().catch(() => null);
    setBusy(false);
    if (result?.success) setState(null);
    else setError(t("restoreBanner.errors.dismiss"));
  }, [t]);

  const undo = useCallback(async () => {
    setBusy(true);
    const result = await window.electronAPI?.restoreUndo?.().catch(() => null);
    if (result?.success) return; // The app restarts into the Undo.
    setBusy(false);
    const code = result?.code ?? "FAILED";
    setError(t(`restoreBanner.errors.${code}`, { defaultValue: t("restoreBanner.errors.FAILED") }));
  }, [t]);

  if (!state) return null;

  const lang = i18n.language;
  const when = state.from?.createdAt ?? state.restoredAt;
  const date = new Intl.DateTimeFormat(lang, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(when));
  const undoUntil = new Intl.DateTimeFormat(lang, { day: "numeric", month: "long" }).format(
    new Date(state.undoUntil)
  );

  const parts: string[] = [];
  const { counts, categories } = state;
  if (categories.history && typeof counts.dictations === "number")
    parts.push(t("restoreBanner.parts.dictations", { count: counts.dictations }));
  if (categories.recordings && counts.recordings)
    parts.push(t("restoreBanner.parts.recordings", { count: counts.recordings }));
  if (categories.settings) parts.push(t("restoreBanner.parts.settings"));
  if (categories.keys && counts.keys)
    parts.push(t("restoreBanner.parts.keys", { count: counts.keys }));
  const list = new Intl.ListFormat(lang, { style: "long", type: "conjunction" }).format(parts);

  const impact = state.impact;
  const retentionLines: string[] = [];
  if (impact?.dictations)
    retentionLines.push(
      t("restoreBanner.retention.dictations", {
        count: impact.dictations,
        period: retentionPeriodLabel(impact.transcriptDays, t),
      })
    );
  if (impact?.recordings)
    retentionLines.push(
      t("restoreBanner.retention.recordings", {
        count: impact.recordings,
        period: retentionPeriodLabel(impact.sweepDays, t),
      })
    );

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 mb-3")} data-restore-banner>
      <div className="rounded-lg border border-primary/20 dark:border-primary/15 bg-primary/5 p-3">
        <div className="flex items-start gap-3">
          <div className="shrink-0 w-8 h-8 rounded-md bg-primary/10 dark:bg-primary/15 flex items-center justify-center">
            <Archive size={16} className="text-primary" aria-hidden="true" />
          </div>
          <div className="flex-1 min-w-0 space-y-1">
            <p className="text-xs font-medium text-foreground">
              {state.from?.computer
                ? t("restoreBanner.title", { date, computer: state.from.computer })
                : t("restoreBanner.titleNoComputer", { date })}
            </p>
            {list && (
              <p className="text-xs text-muted-foreground">
                {t("restoreBanner.restored", { list })}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {t("restoreBanner.reconnect")}{" "}
              {onOpenIntegrations && (
                <button
                  type="button"
                  onClick={onOpenIntegrations}
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {t("restoreBanner.openIntegrations")}
                </button>
              )}
            </p>
            {categories.history && (
              <p className="text-xs text-muted-foreground">{t("restoreBanner.syncHold")}</p>
            )}
            {retentionLines.map((line) => (
              <p key={line} className="text-xs text-amber-700 dark:text-amber-300/90">
                {line}
              </p>
            ))}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <div className="flex items-center gap-3 pt-1">
              <Button
                variant="default"
                size="sm"
                className="h-7 text-xs"
                disabled={busy}
                onClick={() => void dismiss()}
              >
                {retentionLines.length > 0
                  ? t("restoreBanner.dismissAndClean")
                  : t("restoreBanner.dismiss")}
              </Button>
              {state.canUndo && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setConfirmUndo(true);
                  }}
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                >
                  {t("restoreBanner.undo", { date: undoUntil })}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={confirmUndo}
        onOpenChange={setConfirmUndo}
        title={t("restoreBanner.undoConfirm.title")}
        description={t("restoreBanner.undoConfirm.description")}
        confirmText={t("restoreBanner.undoConfirm.button")}
        cancelText={t("common.cancel")}
        variant="destructive"
        onConfirm={() => void undo()}
      />
    </div>
  );
}
