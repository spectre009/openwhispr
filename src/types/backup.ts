// Settings › Data › Backups: what main's backup IPC returns (src/helpers/backup/).

export type BackupCategory = "history" | "recordings" | "settings" | "logs" | "keys";
export type BackupCategories = Record<BackupCategory, boolean>;

export type BackupOutcome =
  "complete" | "omissions" | "failed" | "busy" | "destination" | "interrupted" | "cancelled";

export interface BackupProgress {
  jobId?: string;
  phase: "starting" | "snapshot" | "settings" | "database" | "writing" | "verifying";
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
