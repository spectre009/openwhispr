// IPC for Settings › Data › Backups. Starting a backup is accepted only from the Control Panel's
// own frame, since it may carry the keys passphrase (which is passed to the job in memory and
// never logged, stored or written to a request). Show in folder opens only archives a receipt
// names.

const path = require("path");
const { CATEGORIES } = require("./manifest");
const { verifyArchive } = require("./verify");

function summarizeManifest(manifest) {
  return {
    jobId: manifest.jobId,
    createdAt: manifest.createdAt,
    trigger: manifest.trigger,
    complete: manifest.complete,
    omissions: manifest.omissions.length,
    computer: manifest.source.computer,
    appVersion: manifest.app.version,
    categories: manifest.categories,
    members: manifest.members.length,
    keys: manifest.keys?.count ?? 0,
    rowCounts: manifest.database?.rowCounts ?? null,
  };
}

function cleanCategories(value) {
  if (!value || typeof value !== "object") return null;
  const out = {};
  for (const c of CATEGORIES) {
    if (typeof value[c] !== "boolean") return null;
    out[c] = value[c];
  }
  return out;
}

function registerBackupIpc({
  ipcMain,
  service,
  isControlPanelFrame,
  environmentManager,
  dialog,
  getWindow,
  shell,
  extraState = () => ({}),
  scheduleSettings = null,
  openTaskScheduler = () => {},
  getHealth = () => null,
}) {
  ipcMain.handle("backup-health-get", () => getHealth());

  // The Nightly card. Without scheduleSettings (not Windows, not installed) it says so.
  ipcMain.handle("backup-schedule-get", () =>
    scheduleSettings ? scheduleSettings.get() : { available: false, reason: "unsupported" }
  );

  ipcMain.handle("backup-schedule-save", (event, input) => {
    if (!isControlPanelFrame(event)) return { success: false, code: "FORBIDDEN" };
    if (!scheduleSettings) return { success: false, code: "BACKUP_SCHEDULE_UNAVAILABLE" };
    if (!input || typeof input !== "object")
      return { success: false, code: "BACKUP_SCHEDULE_INVALID" };
    return scheduleSettings.save(input);
  });

  // Picks the nightly folder; it's saved with the card, not here.
  ipcMain.handle("backup-schedule-choose-destination", async (event, current) => {
    if (!isControlPanelFrame(event)) return { success: false };
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: typeof current === "string" && current ? current : undefined,
    });
    if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true };
    return { success: true, destination: result.filePaths[0] };
  });

  ipcMain.handle("backup-schedule-run-now", (event) => {
    if (!isControlPanelFrame(event)) return { started: false, error: { code: "FORBIDDEN" } };
    return service.startNightlyNow();
  });

  ipcMain.handle("backup-schedule-open-task-scheduler", () => {
    openTaskScheduler();
    return { success: true };
  });

  ipcMain.handle("backup-get-state", () => ({
    ...service.state(),
    ...extraState(),
    destination: environmentManager.getBackupDestination() || null,
  }));

  ipcMain.handle("backup-start", async (event, options) => {
    if (!isControlPanelFrame(event)) return { started: false, error: { code: "FORBIDDEN" } };
    const categories = cleanCategories(options?.categories);
    const destination = options?.destination;
    const passphrase = options?.passphrase;
    if (!categories || typeof destination !== "string" || !path.isAbsolute(destination)) {
      return { started: false, error: { code: "BACKUP_BAD_REQUEST" } };
    }
    if (passphrase !== undefined && typeof passphrase !== "string") {
      return { started: false, error: { code: "BACKUP_BAD_REQUEST" } };
    }
    if (environmentManager.getBackupDestination() !== destination) {
      await environmentManager.saveBackupDestination(destination);
    }
    return service.startFromUi({ categories, destination, passphrase });
  });

  ipcMain.handle("backup-cancel", (_event, jobId) =>
    service.cancel(typeof jobId === "string" ? jobId : undefined)
  );

  ipcMain.handle("backup-choose-destination", async (event) => {
    if (!isControlPanelFrame(event)) return { success: false };
    const current = environmentManager.getBackupDestination() || undefined;
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: current,
    });
    if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true };
    await environmentManager.saveBackupDestination(result.filePaths[0]);
    return { success: true, destination: result.filePaths[0] };
  });

  // Picks a .zip in a file dialog (in main, so the renderer never names a path) and checks it.
  ipcMain.handle("backup-verify", async (event) => {
    if (!isControlPanelFrame(event)) return { ok: false, error: { code: "FORBIDDEN" } };
    const picked = await dialog.showOpenDialog(getWindow(), {
      properties: ["openFile"],
      defaultPath: environmentManager.getBackupDestination() || undefined,
      filters: [{ name: "OpenWhispr backup", extensions: ["zip"] }],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    const file = picked.filePaths[0];
    let last = 0;
    try {
      const result = await verifyArchive(file, {
        onProgress: ({ done, total }) => {
          const now = Date.now();
          if (now - last < 250 && done < total) return;
          last = now;
          if (!event.sender.isDestroyed())
            event.sender.send("backup-verify-progress", { done, total });
        },
      });
      return { ok: true, file, bytes: result.bytes, ...summarizeManifest(result.manifest) };
    } catch (error) {
      return {
        ok: false,
        file,
        error: { code: error.code || "BACKUP_FAILED", message: error.message },
      };
    }
  });

  ipcMain.handle("backup-show-in-folder", (_event, archive) => {
    if (typeof archive !== "string") return { success: false };
    const known = service.jobs.recentReceipts(100).some((r) => r.archive === archive);
    if (!known) return { success: false };
    shell.showItemInFolder(archive);
    return { success: true };
  });
}

module.exports = { registerBackupIpc, summarizeManifest };
