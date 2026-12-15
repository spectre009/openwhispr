import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BackupHealth,
  BackupScheduleInput,
  BackupScheduleSaveResult,
  BackupScheduleState,
} from "../../../types/backup";

export interface BackupScheduleHook {
  state: BackupScheduleState | null;
  /** Main didn't answer. */
  failed: boolean;
  refresh: () => Promise<void>;
  save: (input: BackupScheduleInput) => Promise<BackupScheduleSaveResult>;
}

/**
 * The Nightly card's state (`backup-schedule-get`): read when `active` turns on, after a save
 * and after any backup ends (the 14-day strip and the set's size change).
 */
export function useBackupSchedule(active: boolean): BackupScheduleHook {
  const [state, setState] = useState<BackupScheduleState | null>(null);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const api = typeof window !== "undefined" ? window.electronAPI : undefined;
    if (!api?.backupScheduleGet) {
      setState({ available: false, reason: "unsupported" });
      return;
    }
    const current = ++generation.current;
    try {
      const next = await api.backupScheduleGet();
      if (current !== generation.current) return;
      setState(next ?? null);
      setFailed(!next);
    } catch {
      if (current === generation.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  useEffect(() => {
    const off = window.electronAPI?.onBackupFinished?.(() => {
      if (active) void refresh();
    });
    return () => off?.();
  }, [active, refresh]);

  const save = useCallback(async (input: BackupScheduleInput) => {
    const api = window.electronAPI;
    if (!api?.backupScheduleSave) return { success: false, code: "BACKUP_SCHEDULE_UNAVAILABLE" };
    generation.current++;
    try {
      const result = await api.backupScheduleSave(input);
      if (result?.success && result.state) setState(result.state);
      return result ?? { success: false, code: "BACKUP_TASK_FAILED" };
    } catch (error) {
      return {
        success: false,
        code: "BACKUP_TASK_FAILED",
        message: error instanceof Error ? error.message : undefined,
      };
    }
  }, []);

  return { state, failed, refresh, save };
}

/** Whether the nightly backup is falling behind (main's backupHealth.js), kept current. */
export function useBackupHealth(): BackupHealth | null {
  const [health, setHealth] = useState<BackupHealth | null>(null);
  useEffect(() => {
    const api = typeof window !== "undefined" ? window.electronAPI : undefined;
    let live = true;
    api
      ?.backupHealthGet?.()
      .then((next) => {
        if (live && next) setHealth(next);
      })
      .catch(() => {});
    const off = api?.onBackupHealthChanged?.((next) => setHealth(next));
    return () => {
      live = false;
      off?.();
    };
  }, []);
  return health;
}
