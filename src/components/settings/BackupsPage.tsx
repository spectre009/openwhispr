import BackupNowSection from "./backups/BackupNowSection";
import BackupStatusSection from "./backups/BackupStatusSection";
import CommandLineSection from "./backups/CommandLineSection";
import NightlyBackupSection from "./backups/NightlyBackupSection";
import VerifyBackupSection from "./backups/VerifyBackupSection";
import { useBackupState } from "./backups/useBackupState";
import { useBackupHealth, useBackupSchedule } from "./backups/useBackupSchedule";
import { useSettingsVisible } from "./useSettingsVisible";
import { useStorageInventory } from "./useStorageInventory";

/**
 * Settings › Data › Backups: the last backup and recent runs, Back up now (categories with their
 * sizes, the folder, the keys passphrase, progress and result), the nightly backup (its Windows
 * task, retention and size cap), Verify a backup, and the command line. Its header comes from
 * SettingsPage. Main's state and Storage's sizes are read when the page shows while Settings is
 * visible; a running backup's progress follows main's broadcast.
 */
export default function BackupsPage({ showing }: { showing: boolean }) {
  const settingsVisible = useSettingsVisible();
  const active = showing && settingsVisible;
  const inventory = useStorageInventory(active);
  const backup = useBackupState(active);
  const schedule = useBackupSchedule(active);
  const health = useBackupHealth();

  return (
    <div className="space-y-6">
      <BackupStatusSection backup={backup} />
      <div className="border-t border-border/70 pt-6">
        <BackupNowSection backup={backup} inventory={inventory} />
      </div>
      <div className="border-t border-border/70 pt-6">
        <NightlyBackupSection schedule={schedule} backup={backup} health={health} />
      </div>
      <div className="border-t border-border/70 pt-6">
        <VerifyBackupSection />
      </div>
      <div className="border-t border-border/70 pt-6">
        <CommandLineSection
          cliPath={backup.state?.cliPath ?? null}
          destination={backup.state?.destination ?? null}
        />
      </div>
    </div>
  );
}
