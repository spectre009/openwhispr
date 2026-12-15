const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { BackupGuard, BACKUP_RUNNING } = require("../../../src/helpers/backup/backupGuard");

const tick = () => new Promise((r) => setImmediate(r));

test("nothing is refused while no backup runs", async () => {
  const guard = new BackupGuard();
  assert.equal(guard.refusesBulk(), false);
  assert.equal(await guard.refusesTranscription(1), false);
  let ran = false;
  assert.equal(
    guard.runOrDefer("retention", () => (ran = true)),
    false
  );
  assert.equal(ran, true);
  await guard.whenReleased();
});

test("a job refuses bulk deletes and pinned rows, and lets new rows go", async () => {
  const guard = new BackupGuard();
  const release = guard.hold("job_1");
  assert.equal(guard.jobId(), "job_1");
  assert.equal(guard.refusesBulk(), true);
  assert.deepEqual(guard.refusal(), {
    success: false,
    code: BACKUP_RUNNING,
    error: "A backup is running. Try again when it finishes.",
  });
  assert.equal(guard.error().code, BACKUP_RUNNING);
  assert.throws(() => guard.hold("job_2"), (e) => e.code === BACKUP_RUNNING);

  // A single delete waits until the snapshot names its rows.
  const pending = guard.refusesTranscription("7");
  let settled = false;
  pending.then(() => (settled = true));
  await tick();
  assert.equal(settled, false);
  guard.pin([7, 8]);
  assert.equal(await pending, true);
  assert.equal(await guard.refusesTranscription(8), true);
  assert.equal(await guard.refusesTranscription(9001), false, "a dictation made during the backup");

  release();
  release(); // idempotent
  assert.equal(guard.refusesBulk(), false);
  assert.equal(await guard.refusesTranscription(7), false);
});

test("a job that ends before pinning releases the waiters", async () => {
  const guard = new BackupGuard();
  const release = guard.hold("job_1");
  const pending = guard.refusesTranscription(3);
  release();
  assert.equal(await pending, false);
});

test("the retention sweep waits for the job, once, and a newer job defers it again", async () => {
  const guard = new BackupGuard();
  let runs = 0;
  const release = guard.hold("job_1");
  assert.equal(
    guard.runOrDefer("retention", () => runs++),
    true
  );
  guard.runOrDefer("retention", () => runs++);
  release();
  const release2 = guard.hold("job_2");
  await tick();
  assert.equal(runs, 0);
  release2();
  await tick();
  assert.equal(runs, 1);
});

test("a deferred run that throws is reported, not thrown", async () => {
  const errors = [];
  const guard = new BackupGuard({ onDeferredError: (e) => errors.push(e.message) });
  const release = guard.hold("job_1");
  guard.runOrDefer("a", () => {
    throw new Error("boom");
  });
  release();
  await tick();
  assert.deepEqual(errors, ["boom"]);
});

test("whenReleased waits for the job", async () => {
  const guard = new BackupGuard();
  const release = guard.hold("job_1");
  let done = false;
  const waiting = guard.whenReleased().then(() => (done = true));
  await tick();
  assert.equal(done, false);
  release();
  await waiting;
  assert.equal(done, true);
});

// The call sites, as written: each consults the guard before it deletes anything.
const SRC = path.join(__dirname, "..", "..", "..", "src", "helpers");
const ipc = fs.readFileSync(path.join(SRC, "ipcHandlers.js"), "utf8");
const cli = fs.readFileSync(path.join(SRC, "cliBridge.js"), "utf8");

function handlerBody(source, channel) {
  const start = source.indexOf(`ipcMain.handle(\n      "${channel}"`) >= 0
    ? source.indexOf(`ipcMain.handle(\n      "${channel}"`)
    : source.indexOf(`ipcMain.handle("${channel}"`);
  assert.ok(start >= 0, `${channel} handler found`);
  const next = source.indexOf("ipcMain.handle(", start + 10);
  return source.slice(start, next < 0 ? undefined : next);
}

function guardedBefore(body, guard, destructive, where) {
  const g = body.indexOf(guard);
  const d = body.indexOf(destructive);
  assert.ok(g >= 0, `${where}: consults ${guard}`);
  assert.ok(d >= 0, `${where}: calls ${destructive}`);
  assert.ok(g < d, `${where}: the guard comes first`);
}

test("every deleting call site consults the guard first", () => {
  guardedBefore(handlerBody(ipc, "db-clear-transcriptions"), "backupGuard.refusesBulk()", "clearTranscriptions()", "Clear history");
  guardedBefore(handlerBody(ipc, "delete-all-audio"), "backupGuard.refusesBulk()", "clearAllRecordings(", "Clear all recordings");
  guardedBefore(handlerBody(ipc, "cleanup-app"), "backupGuard.refusesBulk()", "deleteAllAudio()", "Reset app data");
  guardedBefore(
    handlerBody(ipc, "delete-transcription-audio"),
    "backupGuard.refusesTranscription(id)",
    "deleteAudio(id)",
    "delete a recording"
  );
  guardedBefore(
    handlerBody(ipc, "db-hard-delete-transcription"),
    "backupGuard.refusesTranscription(id)",
    "hardDeleteTranscription(id)",
    "sync hard delete"
  );
  guardedBefore(handlerBody(ipc, "delete-account-data"), "backupGuard.whenReleased()", "deleteAccountData(", "account deletion");

  const internal = ipc.slice(ipc.indexOf("async deleteTranscriptionInternal(id)"));
  guardedBefore(internal.slice(0, 600), "backupGuard.refusesTranscription(id)", "deleteTranscription(id)", "delete a dictation");
  const sweep = ipc.slice(ipc.indexOf("_runRetentionCleanup() {"));
  guardedBefore(sweep.slice(0, 1500), "backupGuard.isHeld()", "deleteTranscriptionsExpiredBefore(", "retention sweep");
  guardedBefore(ipc, "backupGuard.refusesBulk()\n          ? backupGuard.refusal()", "clearAllRecordings(this.databaseManager),\n      clearLogs", "Storage clear");

  const audioRoute = cli.slice(cli.indexOf('"/v1/transcriptions/", "/audio"'));
  guardedBefore(audioRoute, "backupGuard.refusesTranscription(id)", "deleteAudio(id)", "CLI delete recording");
  assert.match(cli, /await ipc\.deleteTranscriptionInternal\(id\);\n\s+if \(result\?\.code === BACKUP_RUNNING\)/);
  assert.match(cli, /err\.code === BACKUP_RUNNING\) \{\n\s+sendV1Error\(res, 409/);

  // No other path unlinks recordings.
  const unlinkers = [...ipc.matchAll(/audioStorageManager\.(deleteAudio|deleteAudioForTranscriptions|deleteAllAudio|clearAllRecordings|cleanupExpiredAudio)\(/g)];
  assert.equal(unlinkers.length, 10, "a new recording-deleting call site needs the guard and this count");
});
