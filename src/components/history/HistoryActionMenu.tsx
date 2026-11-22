import { Fragment, useEffect, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { ContextMenuItem, ContextMenuSeparator } from "../ui/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "../ui/dropdown-menu";
import {
  copyHistoryReference,
  historyActionDescriptors,
  historyActionSubjectFromItem,
  historyActionSubjectFromRow,
  runHistoryAction,
  type HistoryActionHandlers,
  type HistoryActionId,
  type HistoryActionSubject,
} from "../ui/historyActions";
import {
  Check,
  Copy,
  FolderOpen,
  Link2,
  Loader2,
  RotateCcw,
  TestTube,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Wand2,
} from "../icons";
import { formatHistoryReference } from "../../utils/historyReference";
import type { HistoryItemResult, HistoryListRow } from "../../types/electron";
import { reviewDraftKey, useHistoryViewStore } from "./historyViewStore";

// One menu body for every History menu (the detail's overflow menu, a list
// row's right-click menu, its overflow button and Shift+F10): the shared
// action model (ui/historyActions.ts) rendered with the menu's own items, and
// the dictation's visible reference, OW-<id>, as a chip that copies it.

type LoadedItem = Extract<HistoryItemResult, { success: true }>;

const ICONS: Record<HistoryActionId, typeof Copy> = {
  markGood: ThumbsUp,
  markBad: ThumbsDown,
  copyText: Copy,
  copyId: Link2,
  addToTestSet: TestTube,
  retranscribe: RotateCcw,
  rerunCleanup: Wand2,
  showAudio: FolderOpen,
  delete: Trash2,
};

/** The actions of one dictation as menu items of the given menu kind. */
export function HistoryActionItems({
  kind,
  subject,
  handlers,
  busy = false,
}: {
  kind: "dropdown" | "context";
  subject: HistoryActionSubject;
  handlers: HistoryActionHandlers;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const Item = kind === "context" ? ContextMenuItem : DropdownMenuItem;
  const Separator = kind === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  const descriptors = historyActionDescriptors(subject, { busy });
  return (
    <>
      {descriptors.map((action, index) => {
        const Icon = ICONS[action.id];
        const operable = !action.pending && !action.disabled;
        return (
          <Fragment key={action.id}>
            {index > 0 && descriptors[index - 1].group !== action.group && <Separator />}
            <Item
              data-history-action={action.id}
              disabled={!operable}
              aria-busy={action.pending || undefined}
              onSelect={() => runHistoryAction(action.id, subject, handlers, { busy })}
              className={cn(
                "gap-2.5",
                action.destructive &&
                  "text-destructive focus:bg-destructive/8 focus:text-destructive"
              )}
            >
              {action.pending ? (
                <Loader2 size={14} className="shrink-0 animate-spin opacity-70" />
              ) : (
                <Icon size={14} className="shrink-0 opacity-70" />
              )}
              {t(action.labelKey)}
            </Item>
          </Fragment>
        );
      })}
    </>
  );
}

type RowRead =
  | { status: "loading" }
  | { status: "ready"; result: LoadedItem }
  | { status: "gone" }
  | { status: "error" };

/**
 * A list row read in full for its menu, once per opening. The answer is kept
 * only for the row it was asked for, so a menu stays bound to the row it was
 * opened on whatever is selected or read meanwhile.
 */
function useHistoryRowRead(id: number): RowRead {
  const [read, setRead] = useState<RowRead>({ status: "loading" });
  useEffect(() => {
    let current = true;
    setRead({ status: "loading" });
    const getItem = window.electronAPI?.getHistoryItem;
    if (!getItem) {
      setRead({ status: "error" });
      return;
    }
    getItem(id).then(
      (reply) => {
        if (!current) return;
        if (reply?.success && reply.item.id === id) setRead({ status: "ready", result: reply });
        else {
          const code = (reply as { code?: string } | null)?.code;
          setRead({ status: code === "NOT_FOUND" ? "gone" : "error" });
        }
      },
      () => {
        if (current) setRead({ status: "error" });
      }
    );
    return () => {
      current = false;
    };
  }, [id]);
  return read;
}

/**
 * A list row's menu: what its summary allows at once, the rest once the row
 * is read (owner, revision and text pinned to that read). A row gone from
 * History offers nothing.
 */
export function HistoryRowMenuBody({
  row,
  handlers,
  busy,
}: {
  row: HistoryListRow;
  handlers: HistoryActionHandlers;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const read = useHistoryRowRead(row.id);
  // An open 👎 draft of this row counts as its verdict, as in the detail.
  const readOwner = read.status === "ready" ? read.result.owner : null;
  const hasDraft = useHistoryViewStore((state) =>
    readOwner ? !!state.drafts[reviewDraftKey(readOwner, row.id)] : false
  );
  if (read.status === "gone") {
    return (
      <ContextMenuItem disabled data-history-action="gone">
        {t("historyView.actions.gone")}
      </ContextMenuItem>
    );
  }
  const subject =
    read.status === "ready"
      ? historyActionSubjectFromItem(read.result, hasDraft ? { verdict: "bad" } : {})
      : read.status === "error"
        ? // Unreadable: only what the summary allows; the rest stays left out.
          { ...historyActionSubjectFromRow(row), canReview: false, text: "", hasRawText: false }
        : historyActionSubjectFromRow(row);
  return <HistoryActionItems kind="context" subject={subject} handlers={handlers} busy={busy} />;
}

const FEEDBACK_MS = 1500;

/**
 * OW-<id>: the dictation's reference, local to this History. A click copies
 * it and says so in place ("Copied"), announced politely. `row`: inside a list
 * row, out of the tab order (the row's menu has Copy ID for the keyboard) and
 * never taking focus or the click from the list.
 */
export function HistoryReferenceChip({
  id,
  clientId = null,
  variant,
  className,
}: {
  id: number;
  clientId?: string | null;
  variant: "row" | "detail";
  className?: string;
}) {
  const { t } = useTranslation();
  const reference = formatHistoryReference(id);
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );
  if (!reference) return null;
  const copy = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const copied = await copyHistoryReference(id);
    setFeedback(copied ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(null), FEEDBACK_MS);
  };
  const title = [
    t("historyView.reference.copy", { reference }),
    t("historyView.reference.local"),
    clientId ? t("historyView.reference.diagnostic", { clientId }) : "",
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <span className={cn("inline-flex items-center", className)}>
      <button
        type="button"
        data-history-reference={reference}
        tabIndex={variant === "row" ? -1 : undefined}
        onMouseDown={variant === "row" ? (event) => event.preventDefault() : undefined}
        onClick={copy}
        title={variant === "detail" ? title : undefined}
        aria-label={t("historyView.reference.copy", { reference })}
        className={cn(
          "inline-flex h-4 items-center gap-0.5 rounded px-1 font-mono text-[10.5px] leading-none tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
          feedback === "copied"
            ? "text-success"
            : feedback === "failed"
              ? "text-destructive"
              : "text-muted-foreground/80 hover:bg-muted hover:text-foreground dark:hover:bg-white/8"
        )}
      >
        {feedback === "copied" && <Check size={10} className="shrink-0" />}
        <span dir="ltr">
          {feedback === "copied"
            ? t("common.copied")
            : feedback === "failed"
              ? t("historyView.reference.copyFailedShort")
              : reference}
        </span>
      </button>
      <span role="status" className="sr-only">
        {feedback === "copied"
          ? t("historyView.reference.copied", { reference })
          : feedback === "failed"
            ? t("historyView.reference.copyFailed", { reference })
            : ""}
      </span>
    </span>
  );
}
