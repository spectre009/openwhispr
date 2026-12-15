const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The app's side of a restore: restore-state.json read by the banner and the retention pause,
// the three IPC channels (state, Dismiss, Undo) and the Undo session waiting for the app it
// came from to let go of the profile's lock.

const {
  readRestoreState,
  isRetentionPausedByRestore,
  dismissRestoreBanner,
  retentionImpact,
  undoLaunchArgs,
} = require("../../../src/helpers/backup/restoreState");
const { registerRestoreIpc } = require("../../../src/helpers/backup/restoreIpc");
const { parseSessionArgs } = require("../../../src/helpers/backup/restoreSession");
const { handleRestoreLaunch } = require("../../../src/helpers/backup/restoreLaunch");

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const STATE = {
  kind: "restore",
  job: "r0123456789abcdef",
  restoredAt: "2026-12-15T15:00:00.000Z",
  undoUntil: "2026-12-22T15:00:00.000Z",
  from: { name: "backup.zip", computer: "cerberus-x", createdAt: "2026-12-15T10:00:01.000Z" },
  categories: { history: true, recordings: true, settings: true, keys: false },
  counts: { dictations: 3, recordings: 2, keys: 0, settings: true, skills: true },
  originals: "x",
  retentionPaused: true,
  syncHold: true,
};

function tempProfile(t, state = STATE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-restore-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (state) fs.writeFileSync(path.join(dir, "restore-state.json"), JSON.stringify(state));
  return dir;
}

function fakeIpc() {
  const handlers = new Map();
  return {
    handle: (channel, fn) => handlers.set(channel, fn),
    invoke: (channel, event = PANEL) => handlers.get(channel)(event),
  };
}
const PANEL = { panel: true };
const OTHER = { panel: false };

function register(userData, overrides = {}) {
  const ipc = fakeIpc();
  const log = { dismissed: 0, relaunched: null };
  registerRestoreIpc({
    ipcMain: ipc,
    userData,
    isControlPanelFrame: (event) => event.panel === true,
    getDatabase: () => ({ prepare: () => ({ get: () => ({ n: 7 }) }) }),
    audioDir: path.join(userData, "audio"),
    retention: () => ({ transcriptDays: 90, sweepDays: 30 }),
    isBackupRunning: () => false,
    onDismissed: () => (log.dismissed += 1),
    relaunchForUndo: (args) => (log.relaunched = args),
    isDevelopment: false,
    now: () => NOW,
    ...overrides,
  });
  return { ipc, log };
}

test("state: read, pause and dismiss", (t) => {
  const dir = tempProfile(t);
  assert.equal(readRestoreState(dir).job, STATE.job);
  assert.equal(isRetentionPausedByRestore(dir), true);
  assert.equal(dismissRestoreBanner(dir), true);
  assert.equal(isRetentionPausedByRestore(dir), false);
  assert.equal(readRestoreState(dir).dismissed, true);
  assert.equal(readRestoreState(dir).syncHold, true, "dismissing never lifts the sync hold");
});

test("state: no file, a damaged one or another kind pauses nothing", (t) => {
  assert.equal(isRetentionPausedByRestore(tempProfile(t, null)), false);
  const damaged = tempProfile(t, null);
  fs.writeFileSync(path.join(damaged, "restore-state.json"), "{not json");
  assert.equal(isRetentionPausedByRestore(damaged), false);
  assert.equal(readRestoreState(tempProfile(t, { ...STATE, kind: "undo" })), null);
  assert.equal(dismissRestoreBanner(tempProfile(t, null)), false);
});

test("retention impact: transcripts by the database, recordings by file age", (t) => {
  const dir = tempProfile(t, null);
  const audio = path.join(dir, "audio");
  fs.mkdirSync(audio);
  const old = (NOW - 40 * 86_400_000) / 1000;
  for (const [name, mtime] of [
    ["a.webm", old],
    ["b.webm", old],
    ["c.webm", NOW / 1000],
    ["d.txt", old],
  ]) {
    fs.writeFileSync(path.join(audio, name), "x");
    fs.utimesSync(path.join(audio, name), mtime, mtime);
  }
  let asked;
  const db = {
    prepare: (sql) => ({
      get: (arg) => {
        asked = { sql, arg };
        return { n: 11 };
      },
    }),
  };
  const impact = retentionImpact({
    db,
    audioDir: audio,
    transcriptDays: 90,
    sweepDays: 30,
    now: NOW,
  });
  assert.deepEqual(impact, { dictations: 11, recordings: 2, transcriptDays: 90, sweepDays: 30 });
  assert.match(asked.sql, /created_at < datetime\('now', \?\)/);
  assert.equal(asked.arg, "-90 days");
  assert.deepEqual(
    retentionImpact({ db, audioDir: audio, transcriptDays: 0, sweepDays: 0, now: NOW }),
    { dictations: 0, recordings: 0, transcriptDays: 0, sweepDays: 0 },
    "kept forever deletes nothing"
  );
});

test("undo args: a session that waits for the lock, with the app path only in development", () => {
  const packaged = undoLaunchArgs({ argv: ["C:\\OpenWhispr\\OpenWhispr.exe"], defaultApp: false });
  assert.deepEqual(packaged.slice(0, 3), ["--restore-session", "--undo", "--job"]);
  assert.match(packaged[3], /^u[0-9a-f]{16}$/);
  assert.equal(packaged[4], "--wait-lock");
  const dev = undoLaunchArgs({
    argv: ["C:\\repo\\node_modules\\electron\\dist\\electron.exe", "."],
  });
  assert.equal(dev[0], path.resolve("."));
  const opts = parseSessionArgs(["exe", ...packaged]);
  assert.equal(opts.mode, "undo");
  assert.equal(opts.waitLock, true);
  assert.equal(opts.invalid, undefined);
});

test("ipc: the banner's state, with retention's impact while paused", async (t) => {
  const dir = tempProfile(t);
  const { ipc } = register(dir);
  const state = await ipc.invoke("restore-get-state");
  assert.equal(state.canUndo, true);
  assert.equal(state.from.computer, "cerberus-x");
  assert.deepEqual(state.impact, {
    dictations: 7,
    recordings: 0,
    transcriptDays: 90,
    sweepDays: 30,
  });
  assert.equal("originals" in state, false, "the originals path stays in main");
});

test("ipc: no banner without a restore or once dismissed", async (t) => {
  assert.equal(await register(tempProfile(t, null)).ipc.invoke("restore-get-state"), null);
  const dir = tempProfile(t, { ...STATE, dismissed: true, retentionPaused: false });
  assert.equal(await register(dir).ipc.invoke("restore-get-state"), null);
});

test("ipc: Dismiss lets retention run again, only from the Control Panel", async (t) => {
  const dir = tempProfile(t);
  const { ipc, log } = register(dir);
  assert.deepEqual(await ipc.invoke("restore-dismiss", OTHER), {
    success: false,
    code: "NOT_ALLOWED",
  });
  assert.equal(isRetentionPausedByRestore(dir), true);
  assert.deepEqual(await ipc.invoke("restore-dismiss"), { success: true });
  assert.equal(isRetentionPausedByRestore(dir), false);
  assert.equal(log.dismissed, 1);
});

test("ipc: Undo restarts into an Undo session, or says why it can't", async (t) => {
  const dir = tempProfile(t);
  const refused = async (overrides, code, event) => {
    const { ipc, log } = register(dir, overrides);
    assert.deepEqual(await ipc.invoke("restore-undo", event), { success: false, code });
    assert.equal(log.relaunched, null);
  };
  await refused({}, "NOT_ALLOWED", OTHER);
  await refused({ isBackupRunning: () => true }, "BACKUP_RUNNING");
  await refused({ isDevelopment: true }, "DEVELOPMENT");
  await refused({ now: () => Date.parse(STATE.undoUntil) + 1 }, "TOO_OLD");
  await refused({ userData: tempProfile(t, null) }, "NOTHING_TO_UNDO");

  const { ipc, log } = register(dir);
  assert.deepEqual(await ipc.invoke("restore-undo"), { success: true });
  assert.ok(log.relaunched.includes("--undo"));
  assert.ok(log.relaunched.includes("--wait-lock"));
});

test("launch: an Undo waits for the app it came from to let go of the lock", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const userData = tempProfile(t, null);
  const out = path.join(userData, "out");
  let attempts = 0;
  const handlers = {};
  const app = {
    requestSingleInstanceLock: () => ++attempts >= 4,
    on: (name, fn) => (handlers[name] = fn),
    whenReady: () => new Promise(() => {}),
    exit: (code) => (app.exited = code),
    relaunch: () => {},
  };
  const argv = [
    "exe",
    "--restore-session",
    "--undo",
    "--job",
    "u0123456789abcdef",
    "--wait-lock",
    "--out",
    out,
  ];
  assert.equal(handleRestoreLaunch({ app, argv, userData, appArgs: () => [] }), true);
  assert.equal(attempts, 1);
  assert.equal(handlers["second-instance"], undefined, "nothing runs before the lock is held");
  t.mock.timers.tick(500);
  t.mock.timers.tick(500);
  assert.equal(attempts, 3);
  t.mock.timers.tick(500);
  assert.equal(attempts, 4);
  assert.equal(typeof handlers["second-instance"], "function");
  assert.equal(app.exited, undefined);
});

test("launch: an Undo that never gets the lock gives up after 30 s with exit 3", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const userData = tempProfile(t, null);
  const out = path.join(userData, "out");
  const app = {
    requestSingleInstanceLock: () => false,
    on: () => {},
    whenReady: () => new Promise(() => {}),
    exit: (code) => (app.exited = code),
    relaunch: () => {},
  };
  const argv = [
    "exe",
    "--restore-session",
    "--undo",
    "--job",
    "u0123456789abcdef",
    "--wait-lock",
    "--out",
    out,
  ];
  handleRestoreLaunch({ app, argv, userData, appArgs: () => [] });
  for (let i = 0; i < 59; i++) t.mock.timers.tick(500);
  assert.equal(app.exited, undefined);
  t.mock.timers.tick(500);
  assert.equal(app.exited, 3);
  const receipt = JSON.parse(fs.readFileSync(path.join(out, "receipt.json"), "utf8"));
  assert.equal(receipt.outcome, "refused");
});
