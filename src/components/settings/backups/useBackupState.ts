import { useCallback, useEffect, useRef, useState } from "react";
import type { BackupProgress, BackupReceipt, BackupState } from "../../../types/backup";

export interface BackupStateHook {
  state: BackupState | null;
  /** Main didn't answer (no backup service: it failed to start). */
  unavailable: boolean;
  /** The running job's latest progress (from the broadcast, else the state). */
  progress: BackupProgress | null;
  /** The receipt of the backup started here, once it ends (cleared by the next start). */
  finished: BackupReceipt | null;
  refresh: () => Promise<void>;
  setDestination: (destination: string) => void;
  clearFinished: () => void;
  /** Remembers which job this page started, so its receipt shows as the result. */
  trackJob: (jobId: string | undefined) => void;
}

/**
 * Main's backup state (`backup-get-state`): read when `active` turns on and after a backup ends;
 * the running job follows `backup-progress` and `backup-finished`, whichever page started it.
 */
export function useBackupState(active: boolean): BackupStateHook {
  const [state, setState] = useState<BackupState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [finished, setFinished] = useState<BackupReceipt | null>(null);
  const trackedJob = useRef<string | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const api = typeof window !== "undefined" ? window.electronAPI : undefined;
    if (!api?.backupGetState) {
      setUnavailable(true);
      return;
    }
    const current = ++generation.current;
    try {
      const next = await api.backupGetState();
      if (current !== generation.current) return;
      if (next && Array.isArray(next.receipts)) {
        setState(next);
        setUnavailable(false);
        setProgress(next.running ?? null);
      } else {
        setUnavailable(true);
      }
    } catch {
      if (current === generation.current) setUnavailable(true);
    }
  }, []);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  useEffect(() => {
    const api = typeof window !== "undefined" ? window.electronAPI : undefined;
    const offProgress = api?.onBackupProgress?.((next) => setProgress(next));
    const offFinished = api?.onBackupFinished?.((receipt) => {
      setProgress(null);
      if (receipt?.id && receipt.id === trackedJob.current) {
        trackedJob.current = null;
        setFinished(receipt);
      }
      void refresh();
    });
    return () => {
      offProgress?.();
      offFinished?.();
    };
  }, [refresh]);

  const setDestination = useCallback((destination: string) => {
    setState((prev) => (prev ? { ...prev, destination } : prev));
  }, []);

  const clearFinished = useCallback(() => setFinished(null), []);

  const trackJob = useCallback((jobId: string | undefined) => {
    trackedJob.current = jobId ?? null;
    setFinished(null);
  }, []);

  return {
    state,
    unavailable,
    progress,
    finished,
    refresh,
    setDestination,
    clearFinished,
    trackJob,
  };
}
