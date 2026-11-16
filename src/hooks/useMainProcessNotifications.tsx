import { useEffect } from "react";
import type { TFunction } from "i18next";
import type { ToastContextType } from "../components/ui/useToast";

/**
 * Surfaces main-process notifications (hotkey fallback/failure, GPU fallback,
 * learned dictionary corrections) as toasts in the dictation window.
 */
export function useMainProcessNotifications({
  toast,
  dismiss,
  t,
}: {
  toast: ToastContextType["toast"];
  dismiss: ToastContextType["dismiss"];
  t: TFunction;
}): void {
  useEffect(() => {
    const unsubscribeFallback = window.electronAPI?.onHotkeyFallbackUsed?.((data) => {
      toast({
        kind: "hotkeyFallback",
        title: t("app.toasts.hotkeyChanged.title"),
        description: t("app.toasts.hotkeyChanged.description", {
          original: data.original,
          fallback: data.fallback,
        }),
        duration: 8000,
      });
    });

    // Main's translated reason names the hotkey, which matters when several slots
    // restore at startup.
    const unsubscribeFailed = window.electronAPI?.onHotkeyRegistrationFailed?.((data) => {
      toast({
        kind: "hotkeyUnavailable",
        title: t("app.toasts.hotkeyUnavailable.title"),
        description: data?.error || t("app.toasts.hotkeyUnavailable.description"),
        duration: 10000,
      });
    });

    const showGpuFallbackToast = () => {
      let toastId: string;
      toastId = toast({
        kind: "gpuFallback",
        title: t("app.toasts.gpuFallback.title"),
        description: t("app.toasts.gpuFallback.description"),
        duration: 10000,
        actions: [
          {
            label: t("app.toasts.gpuFallback.retry"),
            icon: "retry",
            dismissOnClick: false,
            onClick: async () => {
              try {
                const result = await window.electronAPI?.whisperGpuRetry?.();
                if (result?.success) dismiss(toastId);
              } catch {
                // silently fail — toast stays up for another attempt
              }
            },
          },
        ],
      });
    };
    const unsubscribeCudaFallback =
      window.electronAPI?.onCudaFallbackNotification?.(showGpuFallbackToast);
    const unsubscribeGpuFallback =
      window.electronAPI?.onGpuFallbackNotification?.(showGpuFallbackToast);

    const unsubscribeCorrections = window.electronAPI?.onCorrectionsLearned?.((words) => {
      if (words && words.length > 0) {
        const wordList = words.map((w) => `“${w}”`).join(", ");
        let toastId: string;
        toastId = toast({
          kind: "dictionaryLearned",
          title: t("app.toasts.addedToDict", { words: wordList }),
          variant: "success",
          duration: 6000,
          actions: [
            {
              label: t("app.toasts.undo"),
              dismissOnClick: false,
              onClick: async () => {
                try {
                  const result = await window.electronAPI?.undoLearnedCorrections?.(words);
                  if (result?.success) dismiss(toastId);
                } catch {
                  // silently fail — word stays in dictionary
                }
              },
            },
          ],
        });
      }
    });

    // Suggest mode: the words wait on the Dictionary page. Review opens it;
    // Add puts them in the dictionary at once.
    const unsubscribeSuggested = window.electronAPI?.onCorrectionsSuggested?.((suggestions) => {
      if (!Array.isArray(suggestions) || suggestions.length === 0) return;
      const words = suggestions.map((s) => `“${s.word}”`).join(", ");
      const ids = suggestions.map((s) => s.id);
      let toastId: string;
      toastId = toast({
        kind: "dictionarySuggested",
        // The same suggestion again while its toast shows is one toast.
        dedupeKey: [...ids].sort((a, b) => a - b).join(","),
        title: t("app.toasts.suggestedForDict", { words }),
        duration: 8000,
        actions: [
          {
            label: t("app.toasts.reviewSuggestions"),
            onClick: () => {
              void window.electronAPI?.openDictionarySuggestions?.();
            },
          },
          {
            label: t("app.toasts.addSuggested"),
            dismissOnClick: false,
            onClick: async () => {
              try {
                const result = await window.electronAPI?.acceptDictionarySuggestions?.(ids);
                if (result?.success) dismiss(toastId);
              } catch {
                // The suggestion stays in the inbox.
              }
            },
          },
        ],
      });
    });

    return () => {
      unsubscribeFallback?.();
      unsubscribeFailed?.();
      unsubscribeCudaFallback?.();
      unsubscribeGpuFallback?.();
      unsubscribeCorrections?.();
      unsubscribeSuggested?.();
    };
  }, [toast, dismiss, t]);
}
