// The backup's database copy over a real DatabaseManager (Electron's Node, REQUIRE_DB_TESTS=1):
// the online snapshot from main's own connection, then the worker's finishing steps.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createDb } = require("../harness/db.js");
const { snapshotDatabase } = require("../../../src/helpers/backup/dbSnapshot");
const { prepareStagedDatabase, sealStagedDatabase } = require("../../../src/helpers/backup/stagedDatabase");

const TOKEN = "ya29.SECRET-ACCESS-TOKEN-should-never-be-backed-up";
const REFRESH = "1//SECRET-REFRESH-TOKEN-should-never-be-backed-up";

function stagingDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-staging-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function insertTranscription(db, text, hasAudio) {
  return db.prepare("INSERT INTO transcriptions (text, has_audio) VALUES (?, ?)").run(text, hasAudio ? 1 : 0)
    .lastInsertRowid;
}

test("the snapshot holds committed WAL content, pins recordings and drops no rows", async (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const Database = require("better-sqlite3");
  const db = manager.db;
  assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  const withAudio = [];
  for (let i = 0; i < 500; i++) {
    const id = insertTranscription(db, `dictation ${i} ${"x".repeat(400)}`, i % 3 === 0);
    if (i % 3 === 0) withAudio.push(Number(id));
  }
  // Writes on the same connection while the backup copies pages: they land in the copy.
  const copying = snapshotDatabase(db, stagingDir(t), { Database, pagesPerStep: 5 });
  const during = insertTranscription(db, "made during the backup", true);
  const snap = await copying;

  const copy = new Database(snap.file, { readonly: true });
  try {
    assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
    const live = db.prepare("SELECT COUNT(*) FROM transcriptions").pluck().get();
    assert.equal(copy.prepare("SELECT COUNT(*) FROM transcriptions").pluck().get(), live);
  } finally {
    copy.close();
  }
  assert.deepEqual(
    [...snap.pinnedIds].sort((a, b) => a - b),
    [...withAudio, Number(during)].sort((a, b) => a - b)
  );
  assert.ok(snap.pages > 0);
});

test("finishing purges the calendar tokens' bytes, clears missing recordings and describes the copy", async (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const Database = require("better-sqlite3");
  const db = manager.db;
  db.prepare(
    "INSERT INTO google_calendar_tokens (google_email, access_token, refresh_token, expires_at, scope) VALUES (?, ?, ?, ?, ?)"
  ).run("me@example.com", TOKEN, REFRESH, Date.now(), "calendar");
  const kept = insertTranscription(db, "kept recording", true);
  const missing = insertTranscription(db, "recording that went missing", true);

  const snap = await snapshotDatabase(db, stagingDir(t), { Database });
  // The live database still has them.
  assert.equal(db.prepare("SELECT COUNT(*) FROM google_calendar_tokens").pluck().get(), 1);
  assert.ok(fs.readFileSync(snap.file).includes(TOKEN), "the raw copy holds the token before finishing");

  assert.deepEqual(prepareStagedDatabase(Database, snap.file), { tokenRows: 1 });
  const bytes = fs.readFileSync(snap.file);
  assert.ok(!bytes.includes(TOKEN) && !bytes.includes(REFRESH), "no token bytes left in the file");

  const described = sealStagedDatabase(Database, snap.file, { missingAudioIds: [Number(missing)] });
  assert.equal(described.userVersion, db.pragma("user_version", { simple: true }));
  assert.ok(described.tables.transcriptions.includes("has_audio"));
  assert.equal(described.rowCounts.google_calendar_tokens, 0);
  assert.equal(described.rowCounts.transcriptions, 2);

  const copy = new Database(snap.file, { readonly: true });
  try {
    const flags = Object.fromEntries(
      copy.prepare("SELECT id, has_audio FROM transcriptions").all().map((r) => [r.id, r.has_audio])
    );
    assert.deepEqual(flags, { [kept]: 1, [missing]: 0 });
  } finally {
    copy.close();
  }
  // The live database is untouched.
  assert.equal(db.prepare("SELECT has_audio FROM transcriptions WHERE id = ?").pluck().get(missing), 1);
});

test("a copy that fails integrity_check is refused", async (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const Database = require("better-sqlite3");
  for (let i = 0; i < 200; i++) insertTranscription(manager.db, `row ${i} ${"y".repeat(600)}`, false);
  const snap = await snapshotDatabase(manager.db, stagingDir(t), { Database });
  // Damage an index page of the copy.
  const fd = fs.openSync(snap.file, "r+");
  try {
    const pageSize = 4096;
    const size = fs.fstatSync(fd).size;
    const garbage = Buffer.alloc(pageSize, 0xab);
    for (let page = 3; page * pageSize < size; page += 2) fs.writeSync(fd, garbage, 0, 64, page * pageSize);
  } finally {
    fs.closeSync(fd);
  }
  assert.throws(
    () => sealStagedDatabase(Database, snap.file),
    (e) => e.code === "BACKUP_DATABASE_CORRUPT" || /malformed|corrupt/i.test(e.message)
  );
});
