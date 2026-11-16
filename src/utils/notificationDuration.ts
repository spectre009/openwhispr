// Settings › App & Controls › Notifications › "Keep notifications on screen"
// (`notificationDuration`). Every window's toasts read it when they show
// (Toast.tsx). Dictation error cards keep their own timing: they are sized
// and timed with the floating icon, and most already stay until closed.

export const NOTIFICATION_DURATIONS = ["normal", "longer", "untilClosed"] as const;

export type NotificationDuration = (typeof NOTIFICATION_DURATIONS)[number];

export const NOTIFICATION_DURATION_KEY = "notificationDuration";

export function normalizeNotificationDuration(value: unknown): NotificationDuration {
  return NOTIFICATION_DURATIONS.includes(value as NotificationDuration)
    ? (value as NotificationDuration)
    : "normal";
}

// Longer doubles a timed toast. Until closed keeps the ones with buttons
// (Undo, Add, Review) until they're closed; a plain confirmation such as
// "Copied" still fades, after twice its time. A toast that already stays (0)
// stays.
export function effectiveToastDuration({
  duration,
  presentation,
  hasActions,
  setting,
}: {
  duration: number;
  presentation: string;
  hasActions: boolean;
  setting: NotificationDuration;
}): number {
  if (presentation === "dictation-error" || !(duration > 0)) return duration;
  if (setting === "longer") return duration * 2;
  if (setting === "untilClosed") return hasActions ? 0 : duration * 2;
  return duration;
}

export function readNotificationDuration(): NotificationDuration {
  try {
    return normalizeNotificationDuration(
      globalThis.localStorage?.getItem(NOTIFICATION_DURATION_KEY)
    );
  } catch {
    return "normal";
  }
}
