// The backup service and its IPC over a real DatabaseManager (Electron's Node,
// REQUIRE_DB_TESTS=1), with an in-process stand-in for the worker.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createDb } = require("../harness/db.js");
const { createBackupService, findPublishedArchive } = require("../../../src/helpers/backup/backupService");
const { registerBackupIpc } = require("../../../src/helpers/backup/backupIpc");
const { writeBackupArchive } = require("../../../src/helpers/backup/archiveWriter");
const { BackupGuard } = require("../../../src/helpers/backup/backupGuard");
const { newJobId } = require("../../../src/helpers/backup/jobs");

const header = `[2026-12-14T00:00:00.000Z] [INFO] System Info ${JSON.stringify({ logging: { includeText: false } })}\n`;

function stubWorker(Database, calls, { holdUntil } = {}) {
  return (plan, { onProgress }) => {
    const state = { paused: false, cancelled: false, wake: [] };
    const gate = async () => {
      if (holdUntil) await holdUntil;
      if (state.cancelled) throw Object.assign(new Error("cancelled"), { code: "BACKUP_CANCELLED" });
      while (state.paused && !state.cancelled) await new Promise((r) => state.wake.push(r));
      await new Promise((r) => setImmediate(r));
    };
    return {
      done: writeBackupArchive(structuredClone(plan), { Database, gate, onProgress }),
      pause: () => {
        calls.push("pause");
        state.paused = true;
      },
      resume: () => {
        calls.push("resume");
        state.paused = false;
        state.wake.splice(0).forEach((r) => r());
      },
      cancel: () => {
        state.cancelled = true;
        state.wake.splice(0).forEach((r) => r());
      },
    };
  };
}

function setup(t, overrides = {}) {
  const manager = createDb(t);
  if (!manager) return null;
  const Database = require("better-sqlite3");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-service-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const userData = path.join(root, "userData");
  const dest = path.join(root, "dest");
  for (const d of ["audio", "logs", "skills"]) fs.mkdirSync(path.join(userData, d), { recursive: true });
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(userData, ".env"), "UI_LANGUAGE=en\nOPENAI_API_KEY=sk-env\n");
  fs.writeFileSync(path.join(userData, "logs", "debug-a.log"), header);
  const id = manager.db.prepare("INSERT INTO transcriptions (text, has_audio) VALUES ('x', 1)").run().lastInsertRowid;
  fs.writeFileSync(path.join(userData, "audio", `OpenWhispr-${id}.webm`), Buffer.alloc(2000, 1));

  const broadcasts = [];
  const calls = [];
  let dictating = false;
  const service = createBackupService({
    userData,
    getDatabase: () => manager.db,
    Database,
    audioDir: path.join(userData, "audio"),
    logsDir: path.join(userData, "logs"),
    skillsDir: path.join(userData, "skills"),
    envFile: path.join(userData, ".env"),
    secretKeys: ["OPENAI_API_KEY"],
    readSecrets: () => ({ OPENAI_API_KEY: "sk-live" }),
    settingsReader: { read: async () => ({ localStorage: { theme: "dark", onboardingCompleted: "true" } }) },
    getAppInfo: async () => ({ version: "1.11.1", commit: "abcdef1234567", channel: "selfhost-stable" }),
    computerName: "TESTPC",
    osName: "Windows_NT 10",
    isDictationBusy: () => dictating,
    broadcast: (channel, payload) => broadcasts.push([channel, payload]),
    guard: new BackupGuard(),
    startWorker: stubWorker(Database, calls, overrides),
  });
  return { service, broadcasts, calls, dest, userData, setDictating: (v) => (dictating = v) };
}

const ALL = { history: true, recordings: true, settings: true, logs: true, keys: false };

test("a backup from Settings runs, broadcasts and leaves a receipt", async (t) => {
  const s = setup(t);
  if (!s) return;
  const started = s.service.startFromUi({ categories: ALL, destination: s.dest });
  assert.equal(started.started, true);
  assert.equal(s.service.startFromUi({ categories: ALL, destination: s.dest }).busy, true);
  const receipt = await s.service.whenIdle();
  assert.equal(receipt.outcome, "complete", JSON.stringify(receipt));
  assert.ok(fs.existsSync(receipt.archive));
  assert.ok(s.broadcasts.some(([c]) => c === "backup-progress"));
  assert.deepEqual(
    s.broadcasts.filter(([c]) => c === "backup-finished").map(([, r]) => r.id),
    [started.jobId]
  );
  assert.equal(s.service.state().running, null);
  assert.equal(s.service.state().receipts[0].id, started.jobId);
  const found = await findPublishedArchive(s.dest, started.jobId);
  assert.equal(found.archive, receipt.archive);
  assert.equal(await findPublishedArchive(s.dest, newJobId()), null);
});

test("a dictation pauses the worker and its end resumes it; the heartbeat keeps the progress file fresh", async (t) => {
  let release;
  const hold = new Promise((r) => (release = r));
  const s = setup(t, { holdUntil: hold });
  if (!s) return;
  const { jobId } = s.service.startFromUi({ categories: ALL, destination: s.dest });
  s.setDictating(true);
  await new Promise((r) => setTimeout(r, 1300));
  assert.ok(s.calls.includes("pause"));
  const progressFile = path.join(s.userData, "backups", "progress", `${jobId}.json`);
  assert.ok(Date.now() - fs.statSync(progressFile).mtimeMs < 1500, "heartbeat");
  assert.equal(JSON.parse(fs.readFileSync(progressFile, "utf8")).paused, true);
  s.setDictating(false);
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(s.calls.includes("resume"));
  release();
  assert.equal((await s.service.whenIdle()).outcome, "complete");
});

test("request files: busy while another runs, keys refused, a dead owner's job reconciled", async (t) => {
  let release;
  const hold = new Promise((r) => (release = r));
  const s = setup(t, { holdUntil: hold });
  if (!s) return;
  s.service.startFromUi({ categories: ALL, destination: s.dest });

  const busy = { id: newJobId(), trigger: "cli", categories: ALL, destination: s.dest };
  s.service.jobs.writeRequest(busy);
  await s.service.handleRequest(busy.id);
  assert.equal(s.service.jobs.readReceipt(busy.id).exitCode, 3);

  const keys = { id: newJobId(), trigger: "cli", categories: { ...ALL, keys: true }, destination: s.dest };
  s.service.jobs.writeRequest(keys);
  await s.service.handleRequest(keys.id);
  assert.equal(s.service.jobs.readReceipt(keys.id).error.code, "KEYS_PASSPHRASE_REQUIRED");

  release();
  const first = await s.service.whenIdle();

  // An unreadable request is settled, so no scan picks it up again.
  const garbled = newJobId();
  fs.mkdirSync(s.service.jobs.dirs.requests, { recursive: true });
  fs.writeFileSync(path.join(s.service.jobs.dirs.requests, `${garbled}.json`), "{not json");
  await s.service.handleRequest(garbled);
  assert.equal(s.service.jobs.readReceipt(garbled).error.code, "BACKUP_BAD_REQUEST");
  assert.ok(!s.service.jobs.pendingRequestIds().includes(garbled));

  // A request whose claim's owner is gone: settled from the archive it published.
  const lost = { id: first.id.replace(/....$/, "zzzz"), trigger: "cli", categories: ALL, destination: s.dest };
  s.service.jobs.writeRequest(lost);
  s.service.jobs.claim(lost.id, { pid: 999999, startedAt: 1 });
  await s.service.handleRequest(lost.id);
  assert.equal(s.service.jobs.readReceipt(lost.id).outcome, "interrupted");

  // A fresh request found by the scan runs.
  const queued = { id: newJobId(), trigger: "scheduled", categories: ALL, destination: s.dest };
  s.service.jobs.writeRequest(queued);
  await s.service.scanRequests();
  const done = await s.service.whenIdle();
  assert.equal(done.id, queued.id);
  assert.equal(done.outcome, "complete");
});

test("the IPC takes starts only from the Control Panel's frame and shows only receipts' archives", async (t) => {
  const s = setup(t);
  if (!s) return;
  const handlers = new Map();
  const panelFrame = {};
  const panel = { mainFrame: panelFrame, isDestroyed: () => false, send: () => {} };
  let saved = null;
  const shown = [];
  registerBackupIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    service: s.service,
    isControlPanelFrame: (e) => e.sender === panel && e.senderFrame === panelFrame,
    environmentManager: {
      getBackupDestination: () => saved,
      saveBackupDestination: async (d) => (saved = d),
    },
    dialog: {},
    getWindow: () => undefined,
    shell: { showItemInFolder: (p) => shown.push(p) },
  });
  const fromPanel = { sender: panel, senderFrame: panelFrame };
  const fromElsewhere = { sender: {}, senderFrame: {} };
  const options = { categories: ALL, destination: s.dest, passphrase: undefined };

  assert.deepEqual(await handlers.get("backup-start")(fromElsewhere, options), { started: false, error: { code: "FORBIDDEN" } });
  assert.equal((await handlers.get("backup-start")(fromPanel, { ...options, destination: "relative" })).error.code, "BACKUP_BAD_REQUEST");
  assert.equal((await handlers.get("backup-start")(fromPanel, { ...options, categories: { history: true } })).error.code, "BACKUP_BAD_REQUEST");
  const started = await handlers.get("backup-start")(fromPanel, options);
  assert.equal(started.started, true);
  assert.equal(saved, s.dest);
  const receipt = await s.service.whenIdle();
  assert.deepEqual((await handlers.get("backup-get-state")()).destination, s.dest);

  assert.deepEqual(await handlers.get("backup-show-in-folder")({}, "C:\\Windows\\notepad.exe"), { success: false });
  assert.deepEqual(await handlers.get("backup-show-in-folder")({}, receipt.archive), { success: true });
  assert.deepEqual(shown, [receipt.archive]);
});
