import type { TFunction } from "i18next";
import type { TechnicalErrorDetailsData, ToastActionConfig } from "../components/ui/useToast";
import { SELF_HOSTED_NAME, isProviderSettingsTarget } from "../helpers/providerHttpErrors.js";

export type ProviderSettingsTarget = "speechToText" | "llms" | "noteFormatting" | "noteRecording";

interface DescribableError {
  message?: string;
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  settingsTarget?: string;
  technicalDetails?: TechnicalErrorDetailsData;
  providerMessage?: string;
  attempts?: number;
  retryAfterMs?: number;
}

export interface ProviderErrorDescription {
  description: string;
  /**
   * Short sentences for after the description, when the error says: how many
   * times the request was sent, how long the provider asked to wait, and what
   * it said (quoted as it came, never translated).
   */
  detailLines?: string[];
  technicalDetails?: TechnicalErrorDetailsData;
  settingsTarget?: ProviderSettingsTarget;
}

/** One rendering of a (possibly classified) error for every surface. */
export function describeProviderError(error: unknown, t: TFunction): ProviderErrorDescription {
  if (typeof error === "string") return { description: error };
  const source = (error ?? {}) as DescribableError;
  const description = source.messageKey
    ? String(t(source.messageKey, source.messageParams))
    : source.message || "";
  const settingsTarget = isProviderSettingsTarget(source.settingsTarget)
    ? (source.settingsTarget as ProviderSettingsTarget)
    : undefined;
  const detailLines = providerErrorDetailLines(source, t);
  return {
    description,
    ...(detailLines.length ? { detailLines } : {}),
    ...(source.technicalDetails ? { technicalDetails: source.technicalDetails } : {}),
    ...(settingsTarget ? { settingsTarget } : {}),
  };
}

/**
 * The provider's own words and the request's tries, as short sentences: "Tried
 * 3 times.", "Azure Speech asked to wait 30 seconds.", "Azure Speech said:
 * “…”". Read from the error or its technical details (what crosses IPC and
 * what a cleanup failure keeps). The provider's sentences need its name; a
 * self-hosted server's have their own wording.
 */
export function providerErrorDetailLines(error: unknown, t: TFunction): string[] {
  if (!error || typeof error !== "object") return [];
  const source = error as DescribableError;
  const details = source.technicalDetails ?? {};
  const named = details.provider ?? source.messageParams?.provider;
  const provider = typeof named === "string" && named ? named : null;
  const selfHosted = provider === SELF_HOSTED_NAME;
  const message = source.providerMessage ?? details.providerMessage;
  const attempts = source.attempts ?? details.attempts;
  const retryAfterMs = source.retryAfterMs ?? details.retryAfterMs;
  const lines: string[] = [];
  if (typeof attempts === "number" && Number.isInteger(attempts) && attempts > 1) {
    lines.push(String(t("providerErrors.attempts", { count: attempts })));
  }
  if (provider && typeof retryAfterMs === "number" && retryAfterMs > 0) {
    lines.push(
      String(
        t(selfHosted ? "providerErrors.selfHosted.retryAfter" : "providerErrors.retryAfter", {
          provider,
          count: Math.ceil(retryAfterMs / 1000),
        })
      )
    );
  }
  if (provider && typeof message === "string" && message) {
    lines.push(
      String(
        t(selfHosted ? "providerErrors.selfHosted.providerSaid" : "providerErrors.providerSaid", {
          provider,
          message,
        })
      )
    );
  }
  return lines;
}

// Sentences on one line: a space between them, none after a full-width stop or
// closing bracket (Chinese and Japanese take none).
const FULL_WIDTH_END = /[。！？」』]$/u;

/** providerErrorDetailLines on one line, for a compact card; "" when there are none. */
export function providerErrorDetailLine(error: unknown, t: TFunction): string {
  return providerErrorDetailLines(error, t).reduce(
    (line, sentence) =>
      !line ? sentence : FULL_WIDTH_END.test(line) ? `${line}${sentence}` : `${line} ${sentence}`,
    ""
  );
}

export function formatProviderErrorDetails(
  details: TechnicalErrorDetailsData,
  t: TFunction
): string {
  const isProvider = Boolean(details.provider);
  const provider =
    details.provider === SELF_HOSTED_NAME
      ? t("settingsPage.aiModels.modes.selfHosted")
      : details.provider;
  return [
    provider ? `${t("providerErrors.details.provider")}: ${provider}` : "",
    details.status !== undefined
      ? `${t("reasoning.enterprise.technicalDetails.httpStatus")}: ${details.status}`
      : "",
    details.exceptionType
      ? `${t("reasoning.enterprise.technicalDetails.awsException")}: ${details.exceptionType}`
      : "",
    details.requestId
      ? `${t(
          isProvider
            ? "providerErrors.details.requestId"
            : "reasoning.enterprise.technicalDetails.awsRequestId"
        )}: ${details.requestId}`
      : "",
    details.attempts !== undefined
      ? `${t("providerErrors.details.attempts")}: ${details.attempts}`
      : "",
    details.retryAfterMs !== undefined
      ? `${t("providerErrors.details.retryAfter")}: ${details.retryAfterMs} ms`
      : "",
    details.providerMessage
      ? `${t("providerErrors.details.providerMessage")}: ${details.providerMessage}`
      : "",
    details.underlyingError
      ? `${t("reasoning.enterprise.technicalDetails.underlyingError")}: ${details.underlyingError}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function openProviderSettings(target: ProviderSettingsTarget): void {
  void window.electronAPI?.openSettingsSection?.(target);
}

/**
 * A stored step failure (helpers/stepFailure.js) in words: the sentence the
 * error card showed, rendered the same way (describeProviderError) from its
 * message key and parameters. Null when it named none (the failure was never
 * classified): show its code instead, as before.
 */
export function describeStepFailure(
  failure: { messageKey?: string; messageParams?: Record<string, string> } | null | undefined,
  t: TFunction
): string | null {
  if (!failure?.messageKey) return null;
  return (
    describeProviderError(
      { messageKey: failure.messageKey, messageParams: failure.messageParams },
      t
    ).description || null
  );
}

/** "Open in History" for a dictation card: its own saved row, once its save says which. */
export function openInHistoryAction(
  rowId: Promise<number | null> | number | null | undefined,
  t: TFunction,
  isCurrent: () => boolean = () => true
): ToastActionConfig {
  return {
    label: t("hooks.audioRecording.errorActions.openInHistory"),
    icon: "history",
    // Navigation never takes the card (or the recording it keeps for Retry) away.
    dismissOnClick: false,
    onClick: async () => {
      let id: number | null = null;
      try {
        id = await Promise.resolve(rowId ?? null);
      } catch {
        id = null;
      }
      if (!Number.isInteger(id) || !isCurrent()) return;
      try {
        await window.electronAPI?.openHistoryItem?.(id as number);
      } catch {
        // The card stays; nothing else depends on it.
      }
    },
  };
}

/**
 * Open Settings (fixable errors) and an icon-only Copy details for a toast or
 * dictation card. `isCurrent` lets a superseded card ignore a late click.
 * Open Settings leaves the card up: the user comes back to it to retry.
 */
export function providerErrorActions(
  error: { settingsTarget?: string; technicalDetails?: TechnicalErrorDetailsData },
  t: TFunction,
  isCurrent: () => boolean = () => true
): ToastActionConfig[] {
  const actions: ToastActionConfig[] = [];
  const { settingsTarget, technicalDetails } = error;
  if (isProviderSettingsTarget(settingsTarget)) {
    actions.push({
      label: t("providerErrors.openSettings"),
      icon: "settings",
      dismissOnClick: false,
      onClick: () => openProviderSettings(settingsTarget as ProviderSettingsTarget),
    });
  }
  if (technicalDetails) {
    actions.push({
      label: t("providerErrors.copyDetails"),
      icon: "copy",
      iconOnly: true,
      dismissOnClick: false,
      feedback: {
        successLabel: t("common.copied"),
        failureLabel: t("hooks.audioRecording.pastePermission.copyFailed"),
      },
      onClick: async () => {
        if (!isCurrent()) return;
        let copied = false;
        try {
          const result = await window.electronAPI?.writeClipboard?.(
            formatProviderErrorDetails(technicalDetails, t)
          );
          copied = result?.success === true;
        } catch {
          copied = false;
        }
        if (isCurrent()) return copied;
      },
    });
  }
  return actions;
}

/** Description and actions for a standard toast reporting a (possibly classified) error. */
export function providerErrorToastProps(
  error: unknown,
  t: TFunction
): { description: string; actions?: ToastActionConfig[] } {
  const { description, technicalDetails, settingsTarget } = describeProviderError(error, t);
  const actions = providerErrorActions({ settingsTarget, technicalDetails }, t);
  return { description, ...(actions.length ? { actions } : {}) };
}
