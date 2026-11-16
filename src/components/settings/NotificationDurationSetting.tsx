import { useTranslation } from "react-i18next";
import { SettingsRow } from "../ui/SettingsSection";
import { SELECT_CLASS } from "./FloatingIconPlacementRows";
import { useSettingsStore } from "../../stores/settingsStore";
import {
  NOTIFICATION_DURATIONS,
  type NotificationDuration,
} from "../../utils/notificationDuration";

// Settings › App & Controls › Notifications › "Keep notifications on screen"
// (`notificationDuration`, notificationDuration.ts): how long the app's
// pop-ups stay before fading. Read by every window's toasts when they show.

const OPTION_KEYS: Record<NotificationDuration, string> = {
  normal: "settingsPage.general.notifications.durationNormal",
  longer: "settingsPage.general.notifications.durationLonger",
  untilClosed: "settingsPage.general.notifications.durationUntilClosed",
};

export default function NotificationDurationSetting() {
  const { t } = useTranslation();
  const value = useSettingsStore((s) => s.notificationDuration);
  const setValue = useSettingsStore((s) => s.setNotificationDuration);
  const label = t("settingsPage.general.notifications.duration");

  return (
    <SettingsRow
      label={label}
      description={t("settingsPage.general.notifications.durationDescription")}
    >
      <select
        value={value}
        onChange={(e) => setValue(e.target.value as NotificationDuration)}
        className={SELECT_CLASS}
        aria-label={label}
      >
        {NOTIFICATION_DURATIONS.map((option) => (
          <option key={option} value={option}>
            {t(OPTION_KEYS[option])}
          </option>
        ))}
      </select>
    </SettingsRow>
  );
}
