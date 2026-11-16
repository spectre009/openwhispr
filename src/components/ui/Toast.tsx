import * as React from "react";
import { Copy, Check } from "../icons";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import {
  ToastContext,
  type ToastActionConfig,
  type ToastPresentation,
  type ToastProps,
} from "./useToast";
import { isDictationPanelWindow } from "../../utils/windowContext";
import { useSettingsStore } from "../../stores/settingsStore";
import { panelDocksAtTop } from "../../helpers/floatingIconPlacement";
import {
  getDictationErrorActionCount,
  getDictationErrorDuration,
  resolveToastPresentation,
} from "../../helpers/toastPresentation";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { DictationErrorCard } from "../dictation/DictationErrorCard";
import { ToastCard } from "./ToastCard";
import { TechnicalErrorDetails } from "./TechnicalErrorDetails";
import { canShowRepeatOnce, isSameToast } from "./toastDuplicates";
import { effectiveToastDuration, readNotificationDuration } from "../../utils/notificationDuration";
import logger from "../../utils/logger";

// How a toast went: its time ran out, its close button, an action that closes
// it, its caller dismissed it, or a newer dictation error replaced it.
type ToastEnd = "timeout" | "closed" | "action" | "dismissed" | "replaced";

interface ToastState extends ToastProps {
  id: string;
  isExiting?: boolean;
  createdAt: number;
  /** When it first showed; `createdAt` moves when a repeat starts its time again. */
  shownAt: number;
  /** How many repeats it stood for. */
  repeats: number;
  /** Bumped when a repeat starts its time again: the card remounts with a fresh timer and bar. */
  runs: number;
}

// Counts, kinds and reasons only: a toast's text can be dictated or dictionary words.
const logToastEnd = (item: ToastState, how: ToastEnd) => {
  logger.debug(
    "Toast closed",
    {
      kind: item.kind ?? null,
      presentation: item.presentation ?? "standard",
      how,
      shownMs: Date.now() - item.shownAt,
      ...(item.repeats > 0 ? { repeats: item.repeats } : {}),
    },
    "toast"
  );
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = React.useState<ToastState[]>([]);
  const toastsRef = React.useRef<ToastState[]>([]);
  const timersRef = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // A toast can start leaving twice (its timer, then a dismiss during the exit animation).
  const settledRef = React.useRef(new Set<string>());

  React.useEffect(() => {
    toastsRef.current = toasts;
  }, [toasts]);

  // Each toast hears that it went once, however it went: its timer, a close or
  // dismiss, or a newer dictation error replacing it.
  const settle = React.useCallback((item: ToastState | undefined) => {
    if (!item || settledRef.current.has(item.id)) return;
    settledRef.current.add(item.id);
    for (const listener of [item.onSettled, item.onRemoved]) {
      try {
        listener?.();
      } catch {
        // A listener's failure must not keep the toast on screen.
      }
    }
  }, []);

  const clearTimer = React.useCallback((id: string) => {
    const timer = timersRef.current[id];
    if (timer) {
      clearTimeout(timer);
      delete timersRef.current[id];
    }
  }, []);

  const startExitAnimation = React.useCallback(
    (id: string, how: ToastEnd) => {
      const item = toastsRef.current.find((entry) => entry.id === id);
      if (item && !settledRef.current.has(id)) logToastEnd(item, how);
      settle(item);
      setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, isExiting: true } : t)));
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
        settledRef.current.delete(id);
      }, 200);
    },
    [settle]
  );

  const toast = React.useCallback(
    (props: Omit<ToastProps, "id">): string => {
      const now = Date.now();
      const presentation = resolveToastPresentation({
        presentation: props.presentation,
        variant: props.variant,
        isDictationPanel: isDictationPanelWindow(),
      });
      const requested =
        props.duration ??
        (presentation === "dictation-error"
          ? getDictationErrorDuration(props.title, props.description)
          : props.variant === "destructive"
            ? 6000
            : 3500);
      const setting = readNotificationDuration();
      const duration = effectiveToastDuration({
        duration: requested,
        presentation,
        hasActions: (props.actions?.length ?? 0) > 0,
        setting,
      });

      // The same toast again while it's on screen is a bug somewhere (two
      // events for one thing), so it's always a warning. When nothing is lost
      // by it, the one showing stands for both and starts its time again.
      if (presentation !== "dictation-error") {
        const next = { ...props, presentation, duration };
        const twin = toastsRef.current.find(
          (item) =>
            !item.isExiting && item.presentation !== "dictation-error" && isSameToast(item, next)
        );
        if (twin) {
          const showOnce = canShowRepeatOnce(twin, next);
          const running = Boolean(timersRef.current[twin.id]);
          logger.warn(
            "Duplicate toast",
            {
              kind: props.kind ?? null,
              presentation,
              variant: props.variant ?? "default",
              sinceMs: now - twin.shownAt,
              repeats: twin.repeats + 1,
              shownOnce: showOnce,
            },
            "toast"
          );
          if (showOnce) {
            const restarted = { ...twin, repeats: twin.repeats + 1 };
            // A paused one (hovered or focused) stays paused: its card keeps
            // the pause, and resumes it when the pointer or focus leaves.
            if (running && twin.duration && twin.duration > 0) {
              clearTimer(twin.id);
              timersRef.current[twin.id] = setTimeout(
                () => startExitAnimation(twin.id, "timeout"),
                twin.duration
              );
              restarted.createdAt = now;
              restarted.runs = twin.runs + 1;
            }
            setToasts((prev) => prev.map((item) => (item.id === twin.id ? restarted : item)));
            toastsRef.current = toastsRef.current.map((item) =>
              item.id === twin.id ? restarted : item
            );
            // The repeat never showed: it went at once.
            for (const listener of [props.onSettled, props.onRemoved]) {
              try {
                listener?.();
              } catch {
                // Its listener's failure doesn't matter to the toast showing.
              }
            }
            return twin.id;
          }
        }
      }

      const id = Math.random().toString(36).substring(2, 11);
      const newToast: ToastState = {
        ...props,
        presentation,
        duration,
        id,
        createdAt: now,
        shownAt: now,
        repeats: 0,
        runs: 0,
      };

      if (presentation === "dictation-error") {
        // The new error replaces any current one; its auto-dismiss timer must
        // not fire (and re-schedule exit work) for the removed toast.
        for (const item of toastsRef.current) {
          if (item.presentation !== "dictation-error") continue;
          clearTimer(item.id);
          if (!settledRef.current.has(item.id)) logToastEnd(item, "replaced");
          settle(item);
          settledRef.current.delete(item.id);
        }
      }
      setToasts((prev) =>
        presentation === "dictation-error"
          ? [...prev.filter((item) => item.presentation !== "dictation-error"), newToast]
          : [...prev, newToast]
      );
      // Mirror synchronously: dismissByPresentation can run from a child's
      // effect in the same commit, before this provider's effect refreshes
      // toastsRef from state.
      toastsRef.current =
        presentation === "dictation-error"
          ? [
              ...toastsRef.current.filter((item) => item.presentation !== "dictation-error"),
              newToast,
            ]
          : [...toastsRef.current, newToast];

      if (duration > 0) {
        const timer = setTimeout(() => {
          startExitAnimation(id, "timeout");
        }, duration);
        timersRef.current[id] = timer;
      }

      logger.debug(
        "Toast shown",
        {
          kind: props.kind ?? null,
          presentation,
          variant: props.variant ?? "default",
          durationMs: duration,
          ...(duration !== requested ? { requestedMs: requested, setting } : {}),
          actions: props.actions?.length ?? 0,
          onScreen: toastsRef.current.filter((item) => !item.isExiting).length,
        },
        "toast"
      );

      return id;
    },
    [clearTimer, settle, startExitAnimation]
  );

  const dismissByPresentation = React.useCallback(
    (presentation: ToastPresentation) => {
      for (const item of toastsRef.current) {
        if (item.presentation !== presentation) continue;
        clearTimer(item.id);
        startExitAnimation(item.id, "dismissed");
      }
    },
    [clearTimer, startExitAnimation]
  );

  const closeToast = React.useCallback(
    (id: string, how: ToastEnd) => {
      clearTimer(id);
      startExitAnimation(id, how);
    },
    [clearTimer, startExitAnimation]
  );

  const dismiss = React.useCallback(
    (id?: string) => {
      if (id) {
        closeToast(id, "dismissed");
      } else {
        const lastToast = toasts[toasts.length - 1];
        if (lastToast) closeToast(lastToast.id, "dismissed");
      }
    },
    [toasts, closeToast]
  );

  const pauseTimer = React.useCallback(
    (id: string) => {
      clearTimer(id);
    },
    [clearTimer]
  );

  const resumeTimer = React.useCallback(
    (id: string, remainingTime: number) => {
      if (remainingTime > 0) {
        const timer = setTimeout(() => {
          startExitAnimation(id, "timeout");
        }, remainingTime);
        timersRef.current[id] = timer;
      }
    },
    [startExitAnimation]
  );

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id in timers) {
        clearTimeout(timers[id]);
      }
    };
  }, []);

  const dictationErrorActionCount = getDictationErrorActionCount(toasts);

  return (
    <ToastContext.Provider
      value={{
        toast,
        dismiss,
        toastCount: toasts.length,
        dictationErrorActionCount,
        dismissByPresentation,
      }}
    >
      {children}
      <ToastViewport
        toasts={toasts}
        onDismiss={closeToast}
        onPauseTimer={pauseTimer}
        onResumeTimer={resumeTimer}
      />
    </ToastContext.Provider>
  );
};

const ToastViewport: React.FC<{
  toasts: ToastState[];
  onDismiss: (id: string, how: ToastEnd) => void;
  onPauseTimer: (id: string) => void;
  onResumeTimer: (id: string, remainingTime: number) => void;
}> = ({ toasts, onDismiss, onPauseTimer, onResumeTimer }) => {
  const isDictationPanel = React.useMemo(isDictationPanelWindow, []);
  // The dictation pill can dock at its window's top edge, which then grows
  // downward: toasts open below the pill there instead of above it.
  const pillDocksAtTop = useSettingsStore((s) => panelDocksAtTop(s.panelStartPosition));
  // Keep the error viewport anchored through its exit animation so the card
  // does not jump back to the standard toast position while fading out.
  const hasDictationError = toasts.some((toast) => toast.presentation === "dictation-error");

  if (toasts.length === 0) return null;

  // A live preview can keep the native window short. Safe end alignment lets
  // taller standard cards start below the top gutter instead of clipping Close;
  // under a top-docked pill they start below it and run toward the bottom gutter.
  const dictationPanelPlacement = hasDictationError
    ? cn("inset-x-3 [&>*]:w-full [&>*]:max-w-none", pillDocksAtTop ? "top-3" : "bottom-3")
    : pillDocksAtTop
      ? "top-20 bottom-4 end-6"
      : "top-4 bottom-20 end-6 justify-end-safe";

  return (
    <div
      data-toast-viewport=""
      data-toast-stack
      className={cn(
        "fixed z-[100] flex flex-col gap-2 pointer-events-none",
        isDictationPanel ? dictationPanelPlacement : "bottom-5 end-5",
        isDictationPanel &&
          !hasDictationError &&
          toasts.length > 1 &&
          "pointer-events-auto -m-2 overflow-y-auto p-2"
      )}
    >
      {toasts.map((toast) => (
        <Toast
          key={`${toast.id}:${toast.runs}`}
          {...toast}
          onClose={(how: "closed" | "action" = "closed") => {
            try {
              toast.onClose?.();
            } finally {
              onDismiss(toast.id, how);
            }
          }}
          onPauseTimer={() => onPauseTimer(toast.id)}
          onResumeTimer={(remaining) => onResumeTimer(toast.id, remaining)}
        />
      ))}
    </div>
  );
};

const Toast: React.FC<
  ToastState & {
    onClose?: (how?: "closed" | "action") => void;
    onPauseTimer: () => void;
    onResumeTimer: (remaining: number) => void;
  }
> = ({
  title,
  description,
  descriptionHotkey,
  dismissible,
  secondaryDescription,
  copyCommand,
  technicalDetails,
  actions,
  presentation = "standard",
  variant = "default",
  duration = 3500,
  isExiting,
  createdAt,
  onClose,
  onPauseTimer,
  onResumeTimer,
}) => {
  const pausedAtRef = React.useRef<number | null>(null);
  const remainingDurationRef = React.useRef(duration);
  const timerStartedAtRef = React.useRef(createdAt);
  const { copied, copy } = useCopyFeedback(description ?? "", { resetMs: 2000 });
  const { copied: commandCopied, copy: copyRecoveryCommand } = useCopyFeedback(copyCommand ?? "", {
    resetMs: 2000,
  });
  const { t } = useTranslation();
  const [timerPaused, setTimerPaused] = React.useState(false);
  const [errorSurfaceReady, setErrorSurfaceReady] = React.useState(false);
  const isDestructive = variant === "destructive";

  React.useEffect(() => {
    if (presentation !== "dictation-error" || errorSurfaceReady) return undefined;

    // Native error sizing is an enhancement, not a visibility gate. A resize
    // acknowledgment can be delayed or skipped when another panel is handing
    // off the same BrowserWindow, so always reveal the already-mounted card
    // after a short grace period instead of leaving it permanently transparent.
    const fallbackTimer = setTimeout(() => {
      requestAnimationFrame(() => setErrorSurfaceReady(true));
    }, 240);
    return () => clearTimeout(fallbackTimer);
  }, [errorSurfaceReady, presentation]);

  const handleStructuredAction = (structuredAction: ToastActionConfig) => {
    if (structuredAction.dismissOnClick !== false) onClose?.("action");
    return structuredAction.onClick();
  };
  const closeButton = onClose ? () => onClose("closed") : undefined;

  const handleErrorHeightChange = React.useCallback(async (height: number) => {
    try {
      await window.electronAPI?.resizeDictationErrorWindowToContent?.(height);
    } finally {
      // A failed or superseded content-height request must never suppress the
      // actual warning. The initial DICTATION_ERROR width is already usable.
      requestAnimationFrame(() => setErrorSurfaceReady(true));
    }
  }, []);

  // The pointer over it or keyboard focus in it each hold its time; it runs
  // again only once neither does.
  const pauseReasonsRef = React.useRef(new Set<"hover" | "focus">());

  const pause = (reason: "hover" | "focus") => {
    const reasons = pauseReasonsRef.current;
    const wasRunning = reasons.size === 0;
    reasons.add(reason);
    if (!wasRunning || pausedAtRef.current !== null || duration <= 0) return;
    const now = Date.now();
    remainingDurationRef.current = Math.max(
      0,
      remainingDurationRef.current - (now - timerStartedAtRef.current)
    );
    pausedAtRef.current = now;
    setTimerPaused(true);
    onPauseTimer();
  };

  const resume = (reason: "hover" | "focus") => {
    const reasons = pauseReasonsRef.current;
    if (!reasons.delete(reason) || reasons.size > 0) return;
    if (pausedAtRef.current !== null && duration > 0) {
      const remaining = Math.max(remainingDurationRef.current, 500);
      timerStartedAtRef.current = Date.now();
      setTimerPaused(false);
      onResumeTimer(remaining);
    }
    pausedAtRef.current = null;
  };

  const handleMouseEnter = () => pause("hover");
  const handleMouseLeave = () => resume("hover");
  const handleFocus = () => pause("focus");
  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    resume("focus");
  };

  // Structured actions or a recovery command come with a classified error whose
  // description is a sentence to read; otherwise a destructive one is the raw error.
  const rawError =
    isDestructive && !actions?.length && !copyCommand && title ? description : undefined;

  if (presentation === "dictation-error") {
    return (
      <div
        className={cn(
          "pointer-events-auto w-full transition-[opacity,transform] duration-200 ease-out",
          isExiting ? "translate-y-2 scale-[0.98] opacity-0" : "translate-y-0 scale-100 opacity-100"
        )}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={handleFocus}
        onBlur={handleBlur}
      >
        <DictationErrorCard
          title={title}
          description={description}
          descriptionHotkey={descriptionHotkey}
          onDismiss={dismissible ? closeButton : undefined}
          actions={actions ?? []}
          onAction={handleStructuredAction}
          role={isDestructive ? "alert" : "status"}
          tone={isDestructive ? "error" : undefined}
          onPreferredHeightChange={handleErrorHeightChange}
          progressDuration={!isExiting ? duration : 0}
          progressPaused={timerPaused}
          ready={errorSurfaceReady}
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "pointer-events-auto shrink-0 w-100 max-w-[calc(100vw-3rem)]",
        "transition-[opacity,transform] duration-200 ease-out",
        isExiting
          ? "opacity-0 translate-x-2 rtl:-translate-x-2 scale-[0.98]"
          : "toast-enter opacity-100 translate-x-0 scale-100"
      )}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <ToastCard
        title={title}
        description={rawError ? undefined : description}
        descriptionHotkey={descriptionHotkey}
        role={isDestructive ? "alert" : "status"}
        tone={isDestructive ? "error" : variant === "success" ? "success" : undefined}
        onDismiss={closeButton}
        actions={actions ?? []}
        onAction={handleStructuredAction}
        progressDuration={!isExiting ? duration : 0}
        progressPaused={timerPaused}
      >
        {secondaryDescription && (
          <p className="mt-1 text-[13px] leading-snug text-muted-foreground">
            {secondaryDescription}
          </p>
        )}
        {rawError && (
          <div className="mt-2 flex items-start justify-between gap-1.5 rounded-lg border border-border/60 bg-foreground/5 px-2 py-1.5 font-mono text-xs leading-snug text-destructive">
            <span className="min-w-0 select-all wrap-break-word">{rawError}</span>
            <button
              type="button"
              onClick={() => void copy()}
              className="shrink-0 rounded-xs p-0.5 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              aria-label={t("common.copy")}
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            </button>
          </div>
        )}
        {copyCommand && (
          <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-border/60 bg-foreground/5 px-2 py-1.5">
            <code
              dir="ltr"
              className="min-w-0 flex-1 wrap-break-word font-mono text-xs text-muted-foreground select-all"
            >
              {copyCommand}
            </code>
            <button
              type="button"
              onClick={() => void copyRecoveryCommand()}
              className="shrink-0 rounded-xs p-1 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              aria-label={t("reasoning.enterprise.technicalDetails.copyCommand")}
            >
              {commandCopied ? <Check className="size-3" /> : <Copy className="size-3" />}
            </button>
          </div>
        )}
        <TechnicalErrorDetails details={technicalDetails} />
      </ToastCard>
    </div>
  );
};
