/**
 * Whether a backup is running now (main refuses Reset, Clear history and Clear all recordings
 * meanwhile, and account deletion waits for it). False when main can't say.
 */
export async function isBackupRunning(): Promise<boolean> {
  try {
    const state = await window.electronAPI?.backupGetState?.();
    return Boolean(state?.running);
  } catch {
    return false;
  }
}

/** Main's refusal of a delete while a backup runs (backupGuard.js refusal()). */
export function isBackupRefusal(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { code?: unknown }).code === "BACKUP_RUNNING"
  );
}
