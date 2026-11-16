import type { ToastActionConfig } from "./useToast";

// The duplicate rules of ToastProvider (Toast.tsx). Toasts are compared in
// memory only: logs carry a toast's kind, never its text.

export interface ComparableToast {
  kind?: string;
  dedupeKey?: string;
  title?: string;
  description?: string;
  descriptionHotkey?: string;
  secondaryDescription?: string;
  copyCommand?: string;
  presentation?: string;
  variant?: string;
  actions?: ToastActionConfig[];
  duration?: number;
  onClose?: () => void;
  onSettled?: () => void;
  onRemoved?: () => void;
}

const actionLabels = (toast: ComparableToast) =>
  (toast.actions ?? []).map((action) => action.label).join("\u0000");

const sameKey = (a: ComparableToast, b: ComparableToast) =>
  a.dedupeKey != null && a.dedupeKey === b.dedupeKey && a.kind === b.kind;

// The same toast: the caller said so (kind and dedupeKey), or everything a
// reader sees is the same.
export function isSameToast(a: ComparableToast, b: ComparableToast): boolean {
  if (sameKey(a, b)) return true;
  return (
    a.kind === b.kind &&
    (a.presentation ?? "standard") === (b.presentation ?? "standard") &&
    (a.variant ?? "default") === (b.variant ?? "default") &&
    a.title === b.title &&
    a.description === b.description &&
    a.descriptionHotkey === b.descriptionHotkey &&
    a.secondaryDescription === b.secondaryDescription &&
    a.copyCommand === b.copyCommand &&
    actionLabels(a) === actionLabels(b)
  );
}

// Showing a repeat only once loses nothing when the caller said they're the
// same, or when both are timed and the repeat has nothing to click and nothing
// waiting for it to go. Anything else still stacks: two "Removed 2 words"
// toasts can each carry their own Undo, and a toast that stays until closed
// may be dismissed by its own id.
export function canShowRepeatOnce(existing: ComparableToast, next: ComparableToast): boolean {
  if (sameKey(existing, next)) return true;
  return (
    !(next.actions?.length ?? 0) &&
    !next.onClose &&
    !next.onSettled &&
    !next.onRemoved &&
    (existing.duration ?? 0) > 0 &&
    (next.duration ?? 0) > 0
  );
}
