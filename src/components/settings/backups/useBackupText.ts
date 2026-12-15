import { useTranslation } from "react-i18next";

/** "settings couldn't be read (1)": a receipt's or manifest's omission in words. */
export function useOmissionText() {
  const { t } = useTranslation();
  return (category: string, reason: string, count: number) => {
    const categoryText = t(`settingsPage.backups.categories.${category}.label`, {
      defaultValue: category,
    });
    const reasonText = t(`settingsPage.backups.omissionReasons.${reason}`, {
      defaultValue: reason,
    });
    return t("settingsPage.backups.omission", {
      category: categoryText,
      reason: reasonText,
      n: count,
    });
  };
}

/** A failure's code in words, falling back to main's English message. */
export function useBackupErrorText() {
  const { t } = useTranslation();
  return (error: { code?: string; message?: string } | undefined) => {
    if (!error) return t("settingsPage.backups.errors.generic", { code: "?" });
    const known = t(`settingsPage.backups.errors.${error.code}`, { defaultValue: "" });
    if (known) return known;
    return error.message || t("settingsPage.backups.errors.generic", { code: error.code ?? "?" });
  };
}
