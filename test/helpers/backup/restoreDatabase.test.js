// Restore's database checks against real SQLite (Electron's Node: npm run test:electron).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { isNativeBindingUnavailable, skipOrFail } = require("../harness/nativeBinding.js");
const { installElectronStub, setUserDataDir } = require("../harness/electronStub.js");

installElectronStub();

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-restore-db-"));
  t.after(() =>
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  return dir;
}

function loadSqlite(t) {
  try {
    const Database = require("better-sqlite3");
    const probe = new Database(":memory:");
    probe.close();
    return Database;
  } catch (error) {
    if (isNativeBindingUnavailable(error)) skipOrFail(t, error);
    else throw error;
    return null;
  }
}

/** A database written by this build, with two dictations, optionally changed by `tamper`. */
function sourceDatabase(dir, Database, tamper) {
  const DatabaseManager = require("../../../src/helpers/database.js");
  const file = path.join(dir, "source.db");
  const m = new DatabaseManager({ dbPath: file });
  m.db.prepare("INSERT INTO transcriptions (text) VALUES (?), (?)").run("one", "two");
  m.db.pragma("wal_checkpoint(TRUNCATE)");
  m.db.close();
  if (tamper) {
    const db = new Database(file);
    tamper(db);
    db.close();
  }
  return fs.readFileSync(file);
}

function archive(dir, dbBytes) {
  const { ZipWriter } = require("../../../src/helpers/backup/zip64");
  const { buildManifest } = require("../../../src/helpers/backup/manifest");
  const files = { "README.txt": Buffer.from("readme"), "database/transcriptions.db": dbBytes };
  const manifest = buildManifest({
    jobId: "job_0123456789",
    createdAt: "2026-12-15T10:00:00.000Z",
    trigger: "manual",
    app: { version: "1.11.1", commit: null, channel: "selfhost-stable" },
    source: { computer: "cerberus-x", os: "Windows 11" },
    categories: { history: true, recordings: false, settings: false, logs: false, keys: false },
    database: {
      userVersion: 5,
      tables: { transcriptions: ["id"] },
      rowCounts: { transcriptions: 2 },
    },
    members: Object.entries(files).map(([p, b]) => ({
      path: p,
      bytes: b.length,
      sha256: sha(b),
      mtimeMs: 1,
    })),
  });
  const file = path.join(dir, "backup.zip");
  const w = ZipWriter.create(file);
  const mb = Buffer.from(JSON.stringify(manifest));
  w.addBytes("manifest.json", mb);
  for (const [p, b] of Object.entries(files)) w.addBytes(p, b);
  w.close();
  return { file, digest: sha(mb) };
}

function makeRunner(userData, Database, storage = new Map()) {
  const DatabaseManager = require("../../../src/helpers/database.js");
  const {
    createRestoreRunner,
    createProgress,
  } = require("../../../src/helpers/backup/restoreSession");
  return createRestoreRunner({
    fs,
    userData,
    dbFileName: "transcriptions.db",
    secretKeys: [],
    persistedKeys: [],
    parseEnv: () => ({}),
    openStorage: async () => ({
      names: async () => [...storage.keys()],
      values: async (keys) => Object.fromEntries(keys.map((k) => [k, storage.get(k) ?? null])),
      apply: async ({ remove, set }) => {
        for (const k of remove) storage.delete(k);
        for (const [k, v] of Object.entries(set)) storage.set(k, v);
      },
      close: async () => {},
    }),
    openDatabase: (dbPath) => new DatabaseManager({ dbPath }),
    openSqlite: (file, options) => new Database(file, options),
    secretCrypto: { isAvailable: () => true },
    openKeys: async () => ({}),
    freeBytes: () => Infinity,
    progress: createProgress(fs, path.join(userData, "..", "progress.json"), {
      kind: "restore",
      phases: [],
      now: () => new Date(),
    }),
    retryMs: 0,
  });
}

test("a database written by this build restores; the History check counts its rows", async (t) => {
  const Database = loadSqlite(t);
  if (!Database) return;
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  fs.mkdirSync(userData);
  setUserDataDir(userData);
  const { file, digest } = archive(dir, sourceDatabase(dir, Database));
  const storage = new Map();
  const applied = await makeRunner(userData, Database, storage).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: null,
  });
  assert.equal(applied.code, 10, applied.message);
  const done = await makeRunner(userData, Database, storage).resume();
  assert.equal(done.code, 0, done.message);
  const db = new Database(path.join(userData, "transcriptions.db"), { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM transcriptions").get().n, 2);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM transcriptions WHERE has_audio = 1").get().n,
    0
  );
  db.close();
});

test("a newer database (extra column) and a changed one (missing trigger) are refused", async (t) => {
  const Database = loadSqlite(t);
  if (!Database) return;
  for (const [tamper, code] of [
    [
      (db) => db.exec("ALTER TABLE transcriptions ADD COLUMN from_the_future TEXT"),
      "RESTORE_NEWER_SCHEMA",
    ],
    [
      (db) => {
        const t2 = db
          .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' LIMIT 1")
          .get();
        db.exec(`DROP TRIGGER "${t2.name}"`);
        db.exec(`CREATE TRIGGER "${t2.name}" AFTER INSERT ON "${t2.tbl_name}" BEGIN SELECT 1; END`);
      },
      "RESTORE_SCHEMA_UNEXPECTED",
    ],
  ]) {
    const dir = tempDir(t);
    const userData = path.join(dir, "ud");
    fs.mkdirSync(userData);
    setUserDataDir(userData);
    fs.writeFileSync(path.join(userData, "transcriptions.db"), "mine");
    const { file, digest } = archive(dir, sourceDatabase(dir, Database, tamper));
    const r = await makeRunner(userData, Database).apply({
      job: "job12345678",
      zip: file,
      digest,
      include: null,
    });
    assert.equal(r.code, 7, r.message);
    assert.equal(r.errorCode, code);
    assert.equal(fs.readFileSync(path.join(userData, "transcriptions.db"), "utf8"), "mine");
  }
});
