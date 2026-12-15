// Settings › Data › Backups: what main's backup IPC returns (src/helpers/backup/).

export type BackupCategory = "history" | "recordings" | "settings" | "logs" | "keys";
export type BackupCategories = Record<BackupCategory, boolean>;

export type BackupOutcome =
  | "complete"
  | "omissions"
  | "failed"
  | "busy"
  | "destination"
  | "interrupted"
  | "cancelled"
  | "skipped";

export interface BackupProgress {
  jobId?: string;
  phase: "starting" | "snapshot" | "settings" | "database" | "writing" | "verifying" | "pruning";
  done?: number;
  total?: number;
  paused?: boolean;
}

export interface BackupReceipt {
  id: string;
  outcome: BackupOutcome;
  exitCode: number;
  finishedAt: string;
  archive?: string;
  size?: number;
  members?: number;
  categories?: BackupCategories;
  omissions?: number;
  omissionSummary?: Record<string, number>;
  reconciled?: boolean;
  trigger?: "manual" | "cli" | "scheduled";
  setId?: string;
  startedAt?: string;
  snapshotAt?: string;
  degraded?: boolean;
  pruned?: { file: string; reason: "count" | "cap" | "degraded" }[];
  warnings?: { code: string; file?: string }[];
  reason?: string;
  error?: { code: string; message: string };
}

export interface BackupState {
  running: (BackupProgress & { jobId: string; trigger: string }) | null;
  receipts: BackupReceipt[];
  destination: string | null;
  /** The root of the drive OpenWhispr's data is on ("C:\\"), to warn about a same-drive copy. */
  dataRoot?: string | null;
  /** The installed openwhispr-data.cmd; null when running from source or off Windows. */
  cliPath?: string | null;
}

export interface BackupStartResult {
  started: boolean;
  jobId?: string;
  busy?: boolean;
  claimed?: boolean;
  error?: { code: string; message?: string };
}

export interface BackupVerifyResult {
  ok: boolean;
  canceled?: boolean;
  file?: string;
  bytes?: number;
  jobId?: string;
  createdAt?: string;
  trigger?: string;
  complete?: boolean;
  omissions?: number;
  computer?: string;
  appVersion?: string;
  categories?: BackupCategories;
  members?: number;
  keys?: number;
  rowCounts?: Record<string, number> | null;
  error?: { code: string; message: string };
}

// The Nightly card (src/helpers/backup/scheduleSettings.js).

export type BackupDay = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
export type BackupScheduleCategory = "history" | "settings" | "recordings" | "logs";

export interface BackupSchedule {
  enabled: boolean;
  days: BackupDay[];
  time: string;
  destination: string;
  categories: BackupScheduleCategory[];
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
  sizeCapGb: number | null;
  setId: string;
  revisedAt: string | null;
}

export type BackupScheduleInput = Pick<
  BackupSchedule,
  | "enabled"
  | "days"
  | "time"
  | "destination"
  | "categories"
  | "keepDaily"
  | "keepWeekly"
  | "keepMonthly"
  | "sizeCapGb"
>;

export interface BackupTaskState {
  available: boolean;
  reason?: string | null;
  readable?: boolean;
  error?: string;
  uri?: string;
  exists?: boolean;
  state?: string | null;
  lastRunTime?: string | null;
  lastTaskResult?: number | null;
  nextRunTime?: string | null;
  ownedByOther?: boolean;
  /** Differences from the saved settings; [] when in sync. */
  problems?: string[];
}

export interface BackupSlot {
  slot: string;
  status: "ok" | "omissions" | "failed" | "before" | "missed" | "pending";
  exitCode?: number;
  jobId?: string;
  degraded?: boolean;
}

export interface BackupScheduleState {
  available: boolean;
  reason?: string | null;
  schedule?: BackupSchedule;
  nextSlot?: string | null;
  task?: BackupTaskState;
  history?: BackupSlot[];
  set?: { count: number; bytes: number; newestBytes: number | null };
  destination?: {
    exists: boolean;
    freeBytes: number | null;
    disk: { disk: number; diskName: string; label: string; bus: string } | null;
    sameDiskAsData: boolean | null;
  } | null;
}

/** main's backupHealth.js evaluateHealth(). */
export interface BackupHealth {
  enabled: boolean;
  overdue: boolean;
  lastGoodAt?: string | null;
  days?: number;
  thresholdDays?: number;
  lastFailure?: { exitCode: number; at: string } | null;
}

/** main's restoreIpc.js `restore-get-state`: the banner after a restore. */
export interface RestoreBannerState {
  job: string;
  restoredAt: string;
  undoUntil: string;
  canUndo: boolean;
  from: { name: string; computer?: string; createdAt?: string; appVersion?: string } | null;
  categories: Partial<Record<"history" | "recordings" | "settings" | "keys" | "logs", boolean>>;
  counts: {
    dictations?: number | null;
    recordings?: number;
    keys?: number;
    settings?: boolean;
    skills?: boolean;
  };
  retentionPaused: boolean;
  impact: {
    dictations: number;
    recordings: number;
    transcriptDays: number;
    sweepDays: number;
  } | null;
}

export interface BackupScheduleSaveResult {
  success: boolean;
  code?: string;
  errors?: string[];
  problems?: string[];
  message?: string;
  state?: BackupScheduleState;
}
