import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "./useToast";
import { pinHistoryTestCase, storageNoticeKey } from "../../stores/promptTestSetStore";
import { getCachedPlatform } from "../../utils/platform";
import { formatHistoryReference } from "../../utils/historyReference";
import type { HistoryItemResult, HistoryListRow, HistoryVerdict } from "../../types/electron";

// Row actions Home (TranscriptionItem) and the History view share, and the one
// action model behind every History menu: the detail's overflow menu, a list
// row's overflow button, its right-click menu and Shift+F10 all list what
// `historyActionDescriptors` says for the same dictation and run it through
// `runHistoryAction`, so no menu decides availability or behavior on its own.

/** "Show in Explorer", "Reveal in Finder" or "Show in File Manager". */
export function showInFolderLabelKey(platform: string = getCachedPlatform()): string {
  if (platform === "win32") return "controlPanel.history.showInFolderWindows";
  if (platform === "linux") return "controlPanel.history.showInFolderLinux";
  return "controlPanel.history.showInFolder";
}

/**
 * Add to test set: main copies the row's raw transcript into a test case. The
 * cleaned text is never used as the input, so a row without a raw transcript
 * can't be pinned.
 */
export function useAddToTestSet(): (id: number) => Promise<void> {
  const { t } = useTranslation();
  const { toast } = useToast();
  return useCallback(
    async (id: number) => {
      const result = await pinHistoryTestCase(id);
      if (!result.success) {
        toast({
          title: t("controlPanel.history.testSet.failed"),
          description:
            result.code === "NO_RAW_TEXT" ? t("controlPanel.history.testSet.noRawText") : undefined,
          variant: "destructive",
        });
      } else if (result.duplicate) {
        toast({ title: t("controlPanel.history.testSet.already") });
      } else if (result.durable) {
        toast({
          title: t("controlPanel.history.testSet.added"),
          description: t("controlPanel.history.testSet.addedDescription"),
          variant: "success",
        });
      } else {
        toast({
          title: t("controlPanel.history.testSet.addedSession"),
          description: t(storageNoticeKey(result.reason)),
        });
      }
    },
    [t, toast]
  );
}

// ─── The History action model ────────────────────────────────────────────

export type HistoryActionId =
  | "markGood"
  | "markBad"
  | "copyText"
  | "copyId"
  | "addToTestSet"
  | "retranscribe"
  | "rerunCleanup"
  | "showAudio"
  | "delete";

type LoadedHistoryItem = Extract<HistoryItemResult, { success: true }>;

/**
 * What one dictation's actions depend on. `null`: not known until the row is
 * read in full (a list row knows only its summary), so the action is shown
 * but not operable until then.
 */
export interface HistoryActionSubject {
  id: number;
  status: string;
  routeKind: string | null;
  hasAudio: boolean;
  /** The final text Copy text copies; "" when there is none. */
  text: string | null;
  hasRawText: boolean | null;
  /** An assistant command: Re-run cleanup doesn't apply. */
  assistantCommand: boolean | null;
  /** A review can be kept: owner and revision known, a completed or failed row. */
  canReview: boolean | null;
  /** The owner tag and revision the row was read with, pinned for its review. */
  owner: string | null;
  revision: string | null;
  verdict: HistoryVerdict | null;
}

export interface HistoryActionDescriptor {
  id: HistoryActionId;
  labelKey: string;
  /** Not known until the row is read: shown, never operable. */
  pending: boolean;
  /** Known but not operable now (a re-run of the row is going). */
  disabled: boolean;
  destructive: boolean;
  /** A separator goes before the first action of each group. */
  group: "review" | "copy" | "rerun" | "file" | "delete";
}

/** Whether a review of this dictation can be kept (useHistoryReview's own rule). */
export function canReviewHistoryItem(result: LoadedHistoryItem): boolean {
  const { item, owner, revision } = result;
  return !!owner && !!revision && (item.status === "completed" || item.status === "failed");
}

/** A dictation read in full (history-get-item), as the detail and a menu that read it see it. */
export function historyActionSubjectFromItem(
  result: LoadedHistoryItem,
  { verdict }: { verdict?: HistoryVerdict | null } = {}
): HistoryActionSubject {
  const { item, steps } = result;
  const captured = result.status === "captured" && steps.length > 0;
  const assistantCommand =
    captured && (result.route === "agent" || result.context?.intents?.voiceAgent === true);
  return {
    id: item.id,
    status: item.status,
    routeKind: item.routeKind,
    hasAudio: item.hasAudio,
    text: item.status === "completed" ? item.text || "" : "",
    hasRawText: !!item.rawText?.trim(),
    assistantCommand,
    canReview: canReviewHistoryItem(result),
    owner: result.owner,
    revision: result.revision,
    verdict: verdict !== undefined ? verdict : (result.feedback?.verdict ?? null),
  };
}

/** A list row before it is read in full: what needs the full row stays unknown. */
export function historyActionSubjectFromRow(row: HistoryListRow): HistoryActionSubject {
  const completed = row.status === "completed";
  return {
    id: row.id,
    status: row.status,
    routeKind: row.routeKind,
    hasAudio: row.hasAudio,
    text: completed ? null : "",
    hasRawText: completed ? null : false,
    assistantCommand: completed ? null : false,
    canReview: null,
    owner: null,
    revision: null,
    verdict: row.rating ?? null,
  };
}

/**
 * Every menu's actions for one dictation, in order. Unavailable actions are
 * left out (never shown as operable); ones that wait on the full row are
 * `pending`. `busy`: a re-run of this row is going.
 */
export function historyActionDescriptors(
  subject: HistoryActionSubject,
  { busy = false, platform }: { busy?: boolean; platform?: string } = {}
): HistoryActionDescriptor[] {
  const actions: HistoryActionDescriptor[] = [];
  const add = (
    id: HistoryActionId,
    labelKey: string,
    group: HistoryActionDescriptor["group"],
    { pending = false, disabled = false, destructive = false } = {}
  ) => actions.push({ id, labelKey, group, pending, disabled, destructive });
  const completed = subject.status === "completed";

  if (subject.canReview !== false) {
    const pending = subject.canReview === null;
    add(
      "markGood",
      subject.verdict === "good" ? "historyView.actions.removeGood" : "historyView.review.rateGood",
      "review",
      { pending }
    );
    add(
      "markBad",
      subject.verdict === "bad" ? "historyView.actions.editReview" : "historyView.actions.markBad",
      "review",
      { pending }
    );
  }
  if (completed && subject.text !== "") {
    add("copyText", "controlPanel.history.copyText", "copy", { pending: subject.text === null });
  }
  add("copyId", "historyView.actions.copyId", "copy");
  if (completed && subject.hasRawText !== false) {
    add("addToTestSet", "controlPanel.history.testSet.add", "rerun", {
      pending: subject.hasRawText === null,
    });
  }
  if (subject.hasAudio) {
    add("retranscribe", "controlPanel.history.retryTranscription", "rerun", { disabled: busy });
  }
  if (completed && subject.hasRawText !== false && subject.assistantCommand !== true) {
    add("rerunCleanup", "controlPanel.history.rerunCleanup.action", "rerun", {
      pending: subject.hasRawText === null || subject.assistantCommand === null,
      disabled: busy,
    });
  }
  if (subject.hasAudio) add("showAudio", showInFolderLabelKey(platform), "file");
  add("delete", "controlPanel.history.deleteItem", "delete", { destructive: true });
  return actions;
}

/** The callbacks every History menu runs its actions through. */
export interface HistoryActionHandlers {
  onCopy: (text: string) => void;
  onCopyReference: (id: number) => void;
  onAddToTestSet: (id: number) => void;
  /** `cleanupOnly`: Re-run cleanup on the stored raw transcript. */
  onRetry: (id: number, routeKind: string | null, cleanupOnly?: boolean) => void;
  onShowAudioInFolder: (id: number) => void;
  onDelete: (id: number) => void;
  /** 👍 or 👎 under the review's own rules, for the subject's pinned owner and revision. */
  onReview: (subject: HistoryActionSubject, verdict: HistoryVerdict) => void;
}

/**
 * Runs one action for the subject it was offered for, only when that subject
 * still offers it operable (a menu opened on a row stays bound to that row).
 */
export function runHistoryAction(
  action: HistoryActionId,
  subject: HistoryActionSubject,
  handlers: HistoryActionHandlers,
  options: { busy?: boolean } = {}
): boolean {
  const offered = historyActionDescriptors(subject, options).find((entry) => entry.id === action);
  if (!offered || offered.pending || offered.disabled) return false;
  switch (action) {
    case "markGood":
      handlers.onReview(subject, "good");
      break;
    case "markBad":
      handlers.onReview(subject, "bad");
      break;
    case "copyText":
      if (!subject.text) return false;
      handlers.onCopy(subject.text);
      break;
    case "copyId":
      handlers.onCopyReference(subject.id);
      break;
    case "addToTestSet":
      handlers.onAddToTestSet(subject.id);
      break;
    case "retranscribe":
      handlers.onRetry(subject.id, subject.routeKind);
      break;
    case "rerunCleanup":
      handlers.onRetry(subject.id, subject.routeKind, true);
      break;
    case "showAudio":
      handlers.onShowAudioInFolder(subject.id);
      break;
    case "delete":
      handlers.onDelete(subject.id);
      break;
  }
  return true;
}

/** Writes a dictation's visible reference (OW-<id>) to the clipboard; true once written. */
export async function copyHistoryReference(id: number): Promise<boolean> {
  const reference = formatHistoryReference(id);
  if (!reference) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(reference);
      return true;
    }
  } catch {
    // Fall back to main's clipboard below.
  }
  try {
    const result = await window.electronAPI?.writeClipboard?.(reference);
    return result?.success === true;
  } catch {
    return false;
  }
}

/** Copy ID from a menu, which closes: the result is said in a toast. */
export function useCopyHistoryReference(): (id: number) => Promise<boolean> {
  const { t } = useTranslation();
  const { toast } = useToast();
  return useCallback(
    async (id: number) => {
      const reference = formatHistoryReference(id);
      const copied = await copyHistoryReference(id);
      toast(
        copied
          ? {
              title: t("historyView.reference.copied", { reference }),
              variant: "success",
              duration: 2000,
            }
          : { title: t("historyView.reference.copyFailed", { reference }), variant: "destructive" }
      );
      return copied;
    },
    [t, toast]
  );
}
