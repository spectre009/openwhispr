// Settings › Data › Backups: the page's pure parts (what main's receipts and Storage's
// inventory say, turned into what the page shows), kept apart from React for tests.

import type { BackupCategories, BackupCategory, BackupReceipt } from "../../../types/backup";
import type { StorageInventoryResult } from "../../../types/electron";

export const BACKUP_CATEGORIES: readonly BackupCategory[] = [
  "history",
  "settings",
  "recordings",
  "logs",
  "keys",
];

export const DEFAULT_CATEGORIES: BackupCategories = {
  history: true,
  settings: true,
  recordings: true,
  logs: true,
  keys: false,
};

/** Shorter passphrases are refused by main (keysBundle.js MIN_PASSPHRASE_LENGTH). */
export const MIN_PASSPHRASE_LENGTH = 8;

type Inventory = StorageInventoryResult | null;

function itemBytes(inventory: Inventory, id: string): number | null {
  const item = inventory?.items.find((candidate) => candidate.id === id);
  return typeof item?.bytes === "number" ? item.bytes : null;
}

/** Each category's size on disk, from Storage's inventory (null before it's measured). */
export function categorySizes(inventory: Inventory): Record<BackupCategory, number | null> {
  return {
    history: itemBytes(inventory, "database"),
    settings: itemBytes(inventory, "settings"),
    recordings: itemBytes(inventory, "recordings"),
    logs: itemBytes(inventory, "logs"),
    keys: itemBytes(inventory, "secrets"),
  };
}

/** Each category's file count where it means something (recordings, logs). */
export function categoryFiles(inventory: Inventory, id: "recordings" | "logs"): number | null {
  const item = inventory?.items.find((candidate) => candidate.id === id);
  return typeof item?.files === "number" ? item.files : null;
}

/** The local models' size: not backed up, they download again. */
export function modelsBytes(inventory: Inventory): number | null {
  return itemBytes(inventory, "models");
}

/** About how big the archive gets: the chosen categories' sizes (recordings barely compress). */
export function estimateBytes(
  categories: BackupCategories,
  sizes: Record<BackupCategory, number | null>
): number | null {
  let total = 0;
  for (const category of BACKUP_CATEGORIES) {
    if (!categories[category]) continue;
    const size = sizes[category];
    if (size === null) return null;
    total += size;
  }
  return total;
}

/** Recordings belong to their dictations: turning History off turns them off too. */
export function toggleCategory(
  categories: BackupCategories,
  category: BackupCategory,
  on: boolean
): BackupCategories {
  const next = { ...categories, [category]: on };
  if (category === "history" && !on) next.recordings = false;
  if (category === "recordings" && on) next.history = true;
  return next;
}

export type StartBlocker = "running" | "noDestination" | "nothingSelected" | "passphraseTooShort";

/** Why Create backup is off, or null when it can start. */
export function startBlocker({
  categories,
  destination,
  passphrase,
  running,
}: {
  categories: BackupCategories;
  destination: string | null;
  passphrase: string;
  running: boolean;
}): StartBlocker | null {
  if (running) return "running";
  if (!BACKUP_CATEGORIES.some((category) => categories[category])) return "nothingSelected";
  if (!destination) return "noDestination";
  if (categories.keys && [...passphrase.normalize("NFC")].length < MIN_PASSPHRASE_LENGTH)
    return "passphraseTooShort";
  return null;
}

/** The drive letter a Windows path is on, upper-cased ("E:"); null when it has none. */
export function driveOf(target: string | null | undefined): string | null {
  if (!target) return null;
  const match = /^([A-Za-z]):/.exec(target);
  return match ? `${match[1].toUpperCase()}:` : null;
}

/** The drive, when the backup folder is on the drive the data is on. */
export function sameDataDrive(
  destination: string | null,
  dataRoot: string | null | undefined
): string | null {
  const drive = driveOf(destination);
  return drive && drive === driveOf(dataRoot) ? drive : null;
}

const MADE_A_BACKUP = new Set(["complete", "omissions"]);

export function madeABackup(receipt: BackupReceipt): boolean {
  return MADE_A_BACKUP.has(receipt.outcome);
}

/** The newest receipt that made an archive (receipts come newest first). */
export function lastGoodReceipt(receipts: readonly BackupReceipt[]): BackupReceipt | null {
  return receipts.find(madeABackup) ?? null;
}

/** The file name of an archive path (either separator). */
export function archiveFileName(archive: string | undefined): string {
  if (!archive) return "";
  const parts = archive.split(/[\\/]/);
  return parts[parts.length - 1] || archive;
}

/** The folder an archive is in. */
export function archiveFolder(archive: string | undefined): string {
  if (!archive) return "";
  const index = Math.max(archive.lastIndexOf("\\"), archive.lastIndexOf("/"));
  return index > 0 ? archive.slice(0, index) : "";
}

/** A receipt's omission summary ("category:reason" → count) as entries, biggest first. */
export function omissionEntries(
  summary: Record<string, number> | undefined
): Array<{ category: string; reason: string; count: number }> {
  return Object.entries(summary ?? {})
    .map(([key, count]) => {
      const at = key.indexOf(":");
      return {
        category: at > 0 ? key.slice(0, at) : key,
        reason: at > 0 ? key.slice(at + 1) : "",
        count,
      };
    })
    .sort((a, b) => b.count - a.count);
}

/** Progress as a fraction 0–1, or null when there's nothing to measure against. */
export function progressFraction(done?: number, total?: number): number | null {
  if (typeof done !== "number" || typeof total !== "number" || total <= 0) return null;
  return Math.min(1, Math.max(0, done / total));
}
