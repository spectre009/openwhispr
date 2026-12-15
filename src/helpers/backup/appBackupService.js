// The backup service as the app wires it, shared by the normal app (ipcHandlers) and a
// backup-only launch (--backup-session, which starts no windows, tray or hotkeys).

const os = require("os");
const path = require("path");

function createAppBackupService({
  app,
  BrowserWindow,
  utilityProcess,
  getDatabase,
  audioDir,
  logger,
  isDictationBusy,
  broadcast,
  guard,
}) {
  const userData = app.getPath("userData");
  const DevServerManager = require("../devServerManager");
  const EnvironmentManager = require("../environment");
  const { getBuildInfo } = require("../buildInfo");
  const { createSettingsReader, readerTarget } = require("./settingsReader");
  const { isPortableLocalStorageKey } = require("./settingsCatalog");
  const { createBackupService } = require("./backupService");
  const secretKeys = EnvironmentManager.SECRET_KEYS ?? [];

  const settingsReader = createSettingsReader({
    BrowserWindow,
    target: readerTarget({
      isDevelopment: process.env.NODE_ENV === "development",
      devServerUrl: DevServerManager.DEV_SERVER_URL,
      path,
    }),
    isPortableKey: isPortableLocalStorageKey,
    log: (message, meta) => logger.warn(message, meta, "backup"),
  });

  return createBackupService({
    userData,
    getDatabase,
    // Loaded when a backup runs (the binding is built for Electron).
    Database: function BackupDatabase(...args) {
      const Database = require("better-sqlite3");
      return new Database(...args);
    },
    audioDir: audioDir ?? path.join(userData, "audio"),
    logsDir: logger.getLogsDir(),
    skillsDir: path.join(userData, "skills"),
    envFile: path.join(userData, ".env"),
    secretKeys,
    readSecrets: () => {
      const out = {};
      for (const name of [...secretKeys, "GITHUB_COPILOT_LOGIN"]) {
        if (typeof process.env[name] === "string" && process.env[name])
          out[name] = process.env[name];
      }
      return out;
    },
    settingsReader,
    utilityProcess,
    getAppInfo: () => getBuildInfo(),
    computerName: os.hostname(),
    osName: `${os.type()} ${os.release()}`,
    isDictationBusy,
    broadcast,
    log: (message, meta) => logger.info(message, meta, "backup"),
    guard,
  });
}

module.exports = { createAppBackupService };
