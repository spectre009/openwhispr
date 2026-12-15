// The Control Panel's restore banner: what was restored, what this computer's retention would
// delete once the banner goes, and Undo. Undo can't run inside the app (it replaces the files
// the app has open), so the app relaunches itself as an Undo session and quits.

const {
  readRestoreState,
  dismissRestoreBanner,
  retentionImpact,
  undoLaunchArgs,
} = require("./restoreState");

function registerRestoreIpc({
  ipcMain,
  userData,
  isControlPanelFrame,
  getDatabase,
  audioDir,
  retention,
  isBackupRunning,
  onDismissed,
  relaunchForUndo,
  isDevelopment = process.env.NODE_ENV === "development",
  logger,
  now = () => Date.now(),
}) {
  const visibleState = () => {
    const state = readRestoreState(userData);
    if (!state || state.dismissed) return null;
    return state;
  };

  ipcMain.handle("restore-get-state", () => {
    const state = visibleState();
    if (!state) return null;
    const { transcriptDays, sweepDays } = retention();
    return {
      job: state.job,
      restoredAt: state.restoredAt,
      undoUntil: state.undoUntil,
      canUndo: Date.parse(state.undoUntil) > now() && !isDevelopment,
      from: state.from ?? null,
      categories: state.categories ?? {},
      counts: state.counts ?? {},
      retentionPaused: Boolean(state.retentionPaused),
      impact: state.retentionPaused
        ? retentionImpact({ db: getDatabase(), audioDir, transcriptDays, sweepDays, now: now() })
        : null,
    };
  });

  ipcMain.handle("restore-dismiss", (event) => {
    if (!isControlPanelFrame(event)) return { success: false, code: "NOT_ALLOWED" };
    try {
      const dismissed = dismissRestoreBanner(userData);
      if (dismissed) {
        logger?.info("Restore banner dismissed; retention resumes", {}, "backup");
        onDismissed?.();
      }
      return { success: true };
    } catch (error) {
      logger?.warn("Restore banner couldn't be dismissed", { error: error?.message }, "backup");
      return { success: false, code: "WRITE_FAILED" };
    }
  });

  ipcMain.handle("restore-undo", (event) => {
    if (!isControlPanelFrame(event)) return { success: false, code: "NOT_ALLOWED" };
    const state = visibleState() ?? readRestoreState(userData);
    if (!state) return { success: false, code: "NOTHING_TO_UNDO" };
    if (Date.parse(state.undoUntil) <= now()) return { success: false, code: "TOO_OLD" };
    if (isDevelopment) return { success: false, code: "DEVELOPMENT" };
    if (isBackupRunning()) return { success: false, code: "BACKUP_RUNNING" };
    logger?.info("Restarting to undo the restore", { job: state.job }, "backup");
    relaunchForUndo(undoLaunchArgs());
    return { success: true };
  });
}

module.exports = { registerRestoreIpc };
