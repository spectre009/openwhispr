// A backup-only launch (`OpenWhispr.exe --backup-session`), started by backupClient.js when no
// app was running: it runs the pending backup requests, one at a time, then ends. main.js starts
// only what a backup needs (logger, database, the backup service); no windows, tray, hotkeys,
// meeting detection, sync or updater.

const SESSION_LIFETIME_MS = 3 * 60 * 60 * 1000;

/** Runs pending requests until none starts. Resolves when the session can end. */
async function runBackupSession({
  service,
  lifetimeMs = SESSION_LIFETIME_MS,
  now = () => Date.now(),
  log = () => {},
}) {
  const startedAt = now();
  await service.scanRequests();
  while (service.isRunning()) {
    await service.whenIdle();
    if (now() - startedAt > lifetimeMs) {
      log("Backup-only launch reached its time limit", {});
      break;
    }
    // Requests that arrived meanwhile (a nudge already started them, or they wait here).
    await service.scanRequests();
  }
}

module.exports = { runBackupSession, SESSION_LIFETIME_MS };
