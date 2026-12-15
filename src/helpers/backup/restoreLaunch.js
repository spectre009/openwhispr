// main.js's restore hook, called right after the userData path is set and before anything else
// reads the profile. `--restore-session …` runs a restore, Undo or status for openwhispr-data
// (or the banner's Undo); any other launch first finishes or rolls back an interrupted restore.
// Either way this process holds the profile's single-instance lock and never becomes the normal
// app: when the app should start afterwards, it relaunches itself with plain arguments.

const fs = require("fs");
const path = require("path");
const {
  createRestoreRunner,
  createProgress,
  createLog,
  parseSessionArgs,
  readPassphraseFromStdin,
  newJobId,
  RESTORE_PHASES,
  UNDO_PHASES,
  DONE_PHASES,
} = require("./restoreSession");
const { EXIT } = require("./restorePlan");
const { renameSyncRetrying } = require("./restoreJournal");

function hasPendingJournal(userData) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(userData, "restore-journal.json"), "utf8"));
    return !DONE_PHASES.has(state?.phase);
  } catch (error) {
    // A journal that exists but can't be read still needs attention (the session reports it).
    return error?.code !== "ENOENT";
  }
}

function writeReceipt(out, receipt) {
  try {
    fs.mkdirSync(out, { recursive: true });
    const tmp = path.join(out, `receipt.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(receipt, null, 1));
    // The CLI polls this folder, so its read can briefly hold receipt.json open.
    renameSyncRetrying(fs, tmp, path.join(out, "receipt.json"));
  } catch {
    // Nothing more can be done; the CLI reports the missing receipt with the exit code.
  }
}

function electronDeps({ app, userData, log, progress }) {
  const { BrowserWindow, session } = require("electron");
  const DatabaseManager = require("../database");
  const Database = require("better-sqlite3");
  const secretCrypto = require("../secretCrypto");
  const { SECRET_KEYS, PERSISTED_KEYS } = require("../environment");
  const { openKeys } = require("./keysBundle");
  const { readerTarget } = require("./settingsReader");
  const DevServerManager = require("../devServerManager");
  const dotenv = require("dotenv");
  const target = readerTarget({
    isDevelopment: process.env.NODE_ENV === "development",
    devServerUrl: DevServerManager.DEV_SERVER_URL,
    path,
  });

  async function openStorage() {
    const win = new BrowserWindow({
      show: false,
      width: 200,
      height: 100,
      skipTaskbar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    try {
      if (target.file) await win.loadFile(target.file);
      else await win.loadURL(target.url);
      if (win.webContents.getURL().toLowerCase() !== target.url.toLowerCase())
        throw new Error("the settings page loaded somewhere unexpected");
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
    const js = (code) => win.webContents.executeJavaScript(code, true);
    return {
      names: () =>
        js(
          "(() => { const n = []; for (let i = 0; i < localStorage.length; i++) n.push(localStorage.key(i)); return n; })()"
        ),
      values: (keys) =>
        js(
          `((k) => Object.fromEntries(k.map((x) => [x, localStorage.getItem(x)])))(${JSON.stringify(keys)})`
        ),
      apply: ({ remove, set }) =>
        js(
          `((r, s) => { for (const k of r) localStorage.removeItem(k); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); return true; })(${JSON.stringify(remove)}, ${JSON.stringify(set)})`
        ),
      close: async () => {
        session.defaultSession.flushStorageData();
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (!win.isDestroyed()) win.destroy();
      },
    };
  }

  return {
    fs,
    userData,
    dbFileName:
      process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db",
    secretKeys: SECRET_KEYS,
    persistedKeys: PERSISTED_KEYS,
    parseEnv: (text) => dotenv.parse(text),
    openStorage,
    openDatabase: (dbPath) => new DatabaseManager({ dbPath }),
    openSqlite: (file, options) => new Database(file, options),
    secretCrypto,
    openKeys,
    freeBytes: (dir) => {
      try {
        const s = fs.statfsSync(dir);
        return s.bavail * s.bsize;
      } catch {
        return Infinity;
      }
    },
    log,
    progress,
  };
}

/**
 * Returns true when this launch is a restore session or a recovery (main.js then returns),
 * false for a normal launch with nothing to recover.
 */
function handleRestoreLaunch({ app, argv, userData, appArgs }) {
  let opts = parseSessionArgs(argv);
  const recovery = !opts && !argv.includes("--backup") && hasPendingJournal(userData);
  if (!opts && !recovery) return false;
  if (recovery) opts = { mode: "resume", start: true, recovery: true };

  const job = opts.job ?? newJobId();
  const out = opts.out ? path.resolve(opts.out) : path.join(userData, "backups", "restore", job);
  const now = () => new Date();
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, "restore.log");
  const log = createLog(fs, logFile, now);
  // Read before anything else (and only when asked): the pipe is the passphrase's only route.
  const passphrase = opts.keys ? readPassphraseFromStdin() : null;

  let openAfter = false;
  const finish = (receipt, { relaunch = null } = {}) => {
    writeReceipt(out, { job, log: logFile, finishedAt: now().toISOString(), ...receipt });
    try {
      const copy = path.join(userData, "backups", "restore", job);
      if (path.resolve(copy) !== out) {
        fs.mkdirSync(copy, { recursive: true });
        fs.copyFileSync(logFile, path.join(copy, "restore.log"));
      }
    } catch {
      // The CLI's copy is enough.
    }
    if (relaunch) app.relaunch({ args: relaunch });
    app.exit(receipt.code ?? EXIT.FAILED);
  };

  if (opts.invalid) {
    finish({ code: EXIT.FAILED, outcome: "failed", message: opts.invalid });
    return true;
  }

  const refuse = () => {
    if (recovery) app.exit(0);
    else
      finish({
        code: EXIT.RUNNING,
        outcome: "refused",
        message: "OpenWhispr is running. Quit it from the tray, then try again.",
      });
  };

  if (app.requestSingleInstanceLock({ restoreJob: job })) {
    runSession();
  } else if (opts.waitLock) {
    // The banner's Undo: the app that started this session is still quitting.
    const deadline = Date.now() + LOCK_WAIT_MS;
    const retry = () => {
      if (app.requestSingleInstanceLock({ restoreJob: job })) runSession();
      else if (Date.now() >= deadline) refuse();
      else setTimeout(retry, LOCK_RETRY_MS);
    };
    setTimeout(retry, LOCK_RETRY_MS);
  } else {
    refuse();
  }
  return true;

  function runSession() {
    app.on("second-instance", (_event, _argv, _cwd, data) => {
      if (data && (data.backupJob || data.restoreJob)) return;
      openAfter = true;
    });
    // The settings window is the only window; closing it must not end the session.
    app.on("window-all-closed", () => {});
    startRunner();
  }

  function startRunner() {
    const kind = opts.mode === "undo" ? "undo" : "restore";
    const progress = createProgress(fs, path.join(out, "progress.json"), {
      kind,
      phases: kind === "undo" ? UNDO_PHASES : RESTORE_PHASES,
      now,
    });

    app.whenReady().then(async () => {
      let runner;
      try {
        runner = createRestoreRunner(electronDeps({ app, userData, log, progress }));
      } catch (error) {
        log("error", "Restore session couldn't start", { error: error?.message });
        finish({ code: EXIT.FAILED, outcome: "failed", message: error?.message ?? String(error) });
        return;
      }
      const startArgs = () => [...appArgs()];
      try {
        if (opts.mode === "status") {
          const pending = runner.pendingJournal();
          finish({
            code: EXIT.OK,
            outcome: "status",
            state: runner.readState(),
            pending: pending ? { kind: pending.kind, phase: pending.phase } : null,
          });
          return;
        }
        let result;
        if (opts.mode === "apply") {
          result = await runner.apply({
            job,
            zip: opts.zip,
            digest: opts.digest,
            include: opts.include,
            passphrase,
          });
        } else if (opts.mode === "undo") {
          result = await runner.undo({ job });
        } else {
          result = (await runner.resume()) ?? {
            code: EXIT.OK,
            outcome: "nothing",
            message: "nothing to finish",
          };
        }
        if (result.code === EXIT.CONTINUE) {
          // Check in a fresh process: it proves the settings reached the disk.
          progress.handoff();
          const args = [...appArgs(), "--restore-session", "--resume", "--job", job, "--out", out];
          if (!opts.start && !openAfter) args.push("--no-start");
          log("info", "Handing over to the checking process", {});
          app.relaunch({ args });
          app.quit();
          return;
        }
        progress.clearHandoff();
        const start = (opts.start || openAfter) && result.code === EXIT.OK;
        const restartAfterRecovery = recovery && result.code !== EXIT.ROLLED_BACK;
        finish(result, { relaunch: start || restartAfterRecovery ? startArgs() : null });
      } catch (error) {
        log("error", "Restore session failed", { error: error?.message, code: error?.code });
        if (recovery) {
          const { dialog } = require("electron");
          dialog.showErrorBox(
            "OpenWhispr couldn't finish an interrupted restore",
            `${error?.message ?? error}\n\nYour data is in ${path.join(userData, "restore-originals")}. Details: ${logFile}`
          );
        }
        finish({
          code: error?.exit ?? EXIT.FAILED,
          outcome: "failed",
          message: error?.message ?? String(error),
          errorCode: error?.code,
        });
      }
    });
  }
}

const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 500;

module.exports = { handleRestoreLaunch, hasPendingJournal };
