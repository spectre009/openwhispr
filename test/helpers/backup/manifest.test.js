const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { ZipWriter } = require("../../../src/helpers/backup/zip64");
const {
  SCHEMA,
  buildManifest,
  validateManifest,
  memberCategory,
  readmeText,
  archiveName,
  ARCHIVE_NAME_PATTERN,
} = require("../../../src/helpers/backup/manifest");
const { verifyArchive } = require("../../../src/helpers/backup/verify");
const { buildZip } = require("../skills/zipFixture");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-manifest-"));
  // fs.promises.rm: Electron's Node rmSync can't remove a file whose handle is still closing.
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

const FILES = {
  "README.txt": Buffer.from("readme"),
  "database/transcriptions.db": Buffer.from("SQLite format 3\0 fake"),
  "settings/settings.json": Buffer.from('{"localStorage":{},"env":{}}'),
  "settings/skills/notes/SKILL.md": Buffer.from("---\nname: notes\n---\n"),
  "recordings/OpenWhispr-1.webm": crypto.randomBytes(5000),
  "logs/debug-2026-12-14T01-00-00.log": Buffer.from("System Info\n"),
};

function fields(overrides = {}) {
  return {
    jobId: "job_0123456789",
    createdAt: "2026-12-14T10:00:00.000Z",
    trigger: "manual",
    app: { version: "1.11.0", commit: "2e646e6d2", channel: "selfhost-stable" },
    source: { computer: "DESKTOP-ABC", os: "Windows 11" },
    categories: { history: true, recordings: true, settings: true, logs: true, keys: false },
    database: {
      userVersion: 5,
      tables: { transcriptions: ["id", "text", "has_audio"], notes: ["id"] },
      rowCounts: { transcriptions: 2, notes: 0 },
    },
    members: Object.entries(FILES).map(([p, b]) => ({ path: p, bytes: b.length, sha256: sha(b), mtimeMs: 1 })),
    ...overrides,
  };
}

/** A real archive written the way the engine writes one. */
function writeArchive(dir, manifest, files = FILES, name = "backup.zip") {
  const file = path.join(dir, name);
  const w = ZipWriter.create(file);
  w.addBytes("manifest.json", Buffer.from(JSON.stringify(manifest)));
  for (const [p, b] of Object.entries(files)) w.addBytes(p, b, { store: p.startsWith("recordings/") });
  w.close();
  return file;
}

const refuses = (m, pattern, code = "BACKUP_MANIFEST_INVALID") =>
  assert.throws(() => validateManifest(m), (e) => e.code === code && pattern.test(e.message));

test("a manifest builds, sorts its members and validates", () => {
  const m = buildManifest(fields());
  assert.equal(m.schema, SCHEMA);
  assert.equal(m.complete, true);
  assert.equal(m.keys, null);
  assert.deepEqual(
    m.members.map((x) => x.path),
    Object.keys(FILES).sort()
  );
  const roundTripped = JSON.parse(JSON.stringify(m));
  assert.deepEqual(validateManifest(roundTripped), m);
});

test("omissions make it incomplete; keys need their member", () => {
  const m = buildManifest(fields({ omissions: [{ category: "recordings", reason: "changed-while-copied", path: "recordings/x.webm" }] }));
  assert.equal(m.complete, false);
  const k = fields({ categories: { ...fields().categories, keys: true }, keys: { count: 3 } });
  assert.throws(() => buildManifest(k), /keys without keys\/keys.enc/);
  const enc = Buffer.from("enc");
  k.members.push({ path: "keys/keys.enc", bytes: 3, sha256: sha(enc), mtimeMs: 1 });
  assert.equal(buildManifest(k).keys.count, 3);
});

test("member paths are an allowlist", () => {
  assert.equal(memberCategory("README.txt"), null);
  assert.equal(memberCategory("database/transcriptions.db"), "history");
  assert.equal(memberCategory("settings/skills/a/b/c.md"), "settings");
  assert.equal(memberCategory("recordings/x.webm"), "recordings");
  assert.equal(memberCategory("logs/debug-1.log"), "logs");
  assert.equal(memberCategory("keys/keys.enc"), "keys");
  for (const bad of [
    "../x",
    "/etc/passwd",
    "C:/x",
    "recordings/a/b.webm",
    "recordings/x.exe",
    "logs/other.txt",
    "keys/other.enc",
    "database/other.db",
    "settings/skills/x",
    "recordings/CON.webm",
    "recordings\\x.webm",
    "manifest.json",
  ]) {
    assert.equal(memberCategory(bad), undefined, bad);
  }
});

test("invalid manifests are refused", () => {
  const good = () => JSON.parse(JSON.stringify(buildManifest(fields())));
  refuses({ ...good(), schema: "openwhispr-backup/v2" }, /unsupported schema/, "BACKUP_SCHEMA_UNSUPPORTED");
  refuses({ ...good(), surprise: 1 }, /unexpected field "surprise"/);
  refuses({ ...good(), jobId: "../x" }, /jobId/);
  refuses({ ...good(), wholeProfile: false }, /wholeProfile/);
  refuses({ ...good(), createdAt: "yesterday" }, /createdAt/);
  refuses({ ...good(), complete: true, omissions: [{ category: "logs", reason: "unreadable" }] }, /complete with omissions/);

  const m1 = good();
  m1.members.push({ path: "recordings/../x.webm", bytes: 1, sha256: "0".repeat(64), mtimeMs: 1 });
  refuses(m1, /path not allowed/);
  const m2 = good();
  m2.members.push({ ...m2.members.find((x) => x.path === "README.txt"), path: "readme.TXT" });
  refuses(m2, /path not allowed|duplicate/);
  const m3 = good();
  m3.members.push({ path: "recordings/OPENWHISPR-1.webm", bytes: 1, sha256: "0".repeat(64), mtimeMs: 1 });
  refuses(m3, /duplicate/);
  const m4 = good();
  m4.categories.logs = false;
  refuses(m4, /outside the archive's categories/);
  const m5 = good();
  m5.categories.history = false;
  refuses(m5, /recordings without history/);
  const m6 = good();
  m6.members[0].sha256 = "XYZ";
  refuses(m6, /sha256/);
  const m7 = good();
  m7.members = m7.members.filter((x) => x.path !== "README.txt");
  refuses(m7, /README/);
  const m8 = good();
  m8.members = m8.members.filter((x) => x.path !== "database/transcriptions.db" && !x.path.startsWith("recordings/"));
  m8.categories.recordings = false;
  refuses(m8, /history without its database/);
  const m9 = good();
  m9.database.rowCounts.ghost = 1;
  refuses(m9, /unknown table/);
  const m10 = good();
  m10.database.tables.transcriptions.push("x; DROP TABLE");
  refuses(m10, /column/);
  refuses(null, /not an object/);
  refuses([], /not an object/);
});

test("archive names are stable, sanitized and unique by suffix", () => {
  const name = archiveName({ computer: "Desk top/ÄBC", date: new Date(2026, 11, 5, 2, 0, 7), suffix: "a3f9" });
  assert.equal(name, "OpenWhispr-backup_Desk-top--BC_2026-12-05_020007_a3f9.zip");
  assert.match(name, ARCHIVE_NAME_PATTERN);
  assert.throws(() => archiveName({ computer: "x", date: new Date(), suffix: "zz" }));
  assert.match(readmeText({ createdAt: "now", computer: "PC", appVersion: "1", categories: fields().categories }), /Contains: history, recordings, settings, logs\./);
});

test("a good archive verifies, with progress", async (t) => {
  const file = writeArchive(tempDir(t), buildManifest(fields()));
  const progress = [];
  const result = await verifyArchive(file, { onProgress: (p) => progress.push(p) });
  const total = Object.values(FILES).reduce((s, b) => s + b.length, 0);
  assert.equal(result.members, Object.keys(FILES).length);
  assert.equal(result.bytes, total);
  assert.deepEqual(progress.at(-1), { done: total, total });
});

async function rejects(file, code) {
  await assert.rejects(verifyArchive(file), (e) => {
    assert.equal(e.code, code, e.message);
    return true;
  });
}

test("the verifier refuses archives that don't match their manifest", async (t) => {
  const dir = tempDir(t);
  const manifest = buildManifest(fields());

  // A member not in the manifest.
  const extra = writeArchive(dir, manifest, { ...FILES, "logs/debug-x.log": Buffer.from("x") }, "extra.zip");
  await rejects(extra, "BACKUP_MEMBERS_MISMATCH");

  // A member missing.
  const { "logs/debug-2026-12-14T01-00-00.log": _log, ...fewer } = FILES;
  const missing = writeArchive(dir, manifest, fewer, "missing.zip");
  await rejects(missing, "BACKUP_MEMBERS_MISMATCH");

  // A member changed with a consistent CRC (only the manifest's SHA-256 catches it).
  const changed = Buffer.from(FILES["recordings/OpenWhispr-1.webm"]);
  changed[100] ^= 1;
  const corrupt = writeArchive(dir, manifest, { ...FILES, "recordings/OpenWhispr-1.webm": changed }, "corrupt.zip");
  await rejects(corrupt, "BACKUP_MEMBER_CORRUPT");

  // A member of another size.
  const longer = writeArchive(dir, manifest, { ...FILES, "README.txt": Buffer.from("readme!") }, "longer.zip");
  await rejects(longer, "BACKUP_MEMBER_CORRUPT");

  // A manifest of another schema.
  const newer = writeArchive(dir, { ...manifest, schema: "openwhispr-backup/v2" }, FILES, "newer.zip");
  await rejects(newer, "BACKUP_SCHEMA_UNSUPPORTED");
});

test("the verifier refuses things that aren't backups", async (t) => {
  const dir = tempDir(t);
  const noManifest = path.join(dir, "plain.zip");
  fs.writeFileSync(noManifest, buildZip([{ path: "README.txt", data: "hi" }]));
  await rejects(noManifest, "BACKUP_NO_MANIFEST");

  const notJson = path.join(dir, "notjson.zip");
  fs.writeFileSync(notJson, buildZip([{ path: "manifest.json", data: "{nope" }]));
  await rejects(notJson, "BACKUP_MANIFEST_INVALID");

  // A manifest that expands past 16 MB is refused before it's parsed.
  const huge = path.join(dir, "huge.zip");
  fs.writeFileSync(huge, buildZip([{ path: "manifest.json", data: " ".repeat(16 * 1024 * 1024 + 1), deflate: true }]));
  await rejects(huge, "BACKUP_MANIFEST_INVALID");

  const garbage = path.join(dir, "garbage.zip");
  fs.writeFileSync(garbage, crypto.randomBytes(4096));
  await rejects(garbage, "BACKUP_NOT_ZIP");

  await rejects(path.join(dir, "absent.zip"), "BACKUP_UNREADABLE");
});

test("a gate that throws stops the check", async (t) => {
  const file = writeArchive(tempDir(t), buildManifest(fields()));
  const cancelled = Object.assign(new Error("cancelled"), { code: "BACKUP_CANCELLED" });
  let calls = 0;
  await assert.rejects(
    verifyArchive(file, {
      gate: async () => {
        if (++calls > 2) throw cancelled;
      },
    }),
    (e) => e === cancelled
  );
});
