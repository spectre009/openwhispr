// A whole backup job over a real DatabaseManager (Electron's Node, REQUIRE_DB_TESTS=1): the
// engine with an in-process stand-in for the worker that runs the same archive writer.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createDb } = require("../harness/db.js");
const { createBackupEngine } = require("../../../src/helpers/backup/engine");
const { writeBackupArchive, logHasNoText } = require("../../../src/helpers/backup/archiveWriter");
const { createBackupJobs, newJobId } = require("../../../src/helpers/backup/jobs");
const { BackupGuard } = require("../../../src/helpers/backup/backupGuard");
const { verifyArchive } = require("../../../src/helpers/backup/verify");
const { ZipReader } = require("../../../src/helpers/backup/zip64");
const { openKeys } = require("../../../src/helpers/backup/keysBundle");
const { contentHash } = require("../../../src/helpers/skills/skillFormat");

const TOKEN = "ya29.SECRET-should-never-be-backed-up";
const SECRET_KEYS = ["OPENAI_API_KEY", "GITHUB_COPILOT_TOKEN"];
const header = (includeText) =>
  `[2026-12-14T00:00:00.000Z] [INFO] System Info ${JSON.stringify({ logging: { includeText } })}\n`;

function inProcessWorker(Database) {
  const state = { paused: false, cancelled: false, wake: [] };
  const flush = () => state.wake.splice(0).forEach((r) => r());
  return (plan, { onProgress }) => {
    const gate = async () => {
      if (state.cancelled) throw Object.assign(new Error("cancelled"), { code: "BACKUP_CANCELLED" });
      while (state.paused && !state.cancelled) await new Promise((r) => state.wake.push(r));
      if (state.cancelled) throw Object.assign(new Error("cancelled"), { code: "BACKUP_CANCELLED" });
      await new Promise((r) => setImmediate(r));
    };
    // A structured-clone round trip, as the real worker receives its plan.
    const done = writeBackupArchive(structuredClone(plan), { Database, gate, onProgress });
    return {
      done,
      pause: () => (state.paused = true),
      resume: () => {
        state.paused = false;
        flush();
      },
      cancel: () => {
        state.cancelled = true;
        flush();
      },
    };
  };
}

async function setup(t, overrides = {}) {
  const manager = createDb(t);
  if (!manager) return null;
  const Database = require("better-sqlite3");
  const db = manager.db;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-engine-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const userData = path.join(root, "userData");
  const audioDir = path.join(userData, "audio");
  const logsDir = path.join(userData, "logs");
  const skillsDir = path.join(userData, "skills");
  const dest = path.join(root, "dest");
  for (const d of [audioDir, logsDir, skillsDir, dest]) fs.mkdirSync(d, { recursive: true });

  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(Number(db.prepare("INSERT INTO transcriptions (text, has_audio) VALUES (?, ?)").run(`t${i}`, i < 4 ? 1 : 0).lastInsertRowid));
  }
  fs.writeFileSync(path.join(audioDir, `OpenWhispr-2026-12-14-10-00-00-${ids[0]}.webm`), Buffer.alloc(9000, 1));
  fs.writeFileSync(path.join(audioDir, `OpenWhispr-2026-12-14-10-00-01-${ids[1]}.webm`), Buffer.alloc(5000, 2));
  fs.writeFileSync(path.join(audioDir, `${ids[2]}.webm`), Buffer.alloc(100, 3)); // legacy name
  // ids[3]'s recording is missing; ids[4] never had one.
  db.prepare(
    "INSERT INTO google_calendar_tokens (google_email, access_token, refresh_token, expires_at, scope) VALUES (?, ?, ?, ?, ?)"
  ).run("me@example.com", TOKEN, TOKEN, 1, "calendar");

  const skill = [{ path: "SKILL.md", data: Buffer.from("---\nname: notes\ndescription: d\n---\nbody\n") }];
  fs.mkdirSync(path.join(skillsDir, "notes"));
  fs.writeFileSync(path.join(skillsDir, "notes", "SKILL.md"), skill[0].data);
  fs.mkdirSync(path.join(skillsDir, "changed"));
  fs.writeFileSync(path.join(skillsDir, "changed", "SKILL.md"), "edited after the snapshot");
  fs.mkdirSync(path.join(skillsDir, ".staging-abc"));
  db.prepare("INSERT INTO skills (name, content_hash) VALUES (?, ?)").run("notes", contentHash(skill));
  db.prepare("INSERT INTO skills (name, content_hash) VALUES (?, ?)").run("changed", "0".repeat(64));

  fs.writeFileSync(path.join(logsDir, "debug-a.log"), header(false) + "line\n");
  fs.writeFileSync(path.join(logsDir, "debug-b-text.log"), header(true) + "dictated words\n");
  fs.writeFileSync(path.join(logsDir, "debug-c.log"), header(true) + "dictated words\n");
  fs.writeFileSync(path.join(logsDir, "debug-old.log"), "no header\n");

  const jobs = createBackupJobs({ root: path.join(userData, "backups") });
  const guard = new BackupGuard();
  const engine = createBackupEngine({
    jobs,
    guard,
    getDatabase: () => db,
    Database,
    userData,
    audioDir,
    logsDir,
    skillsDir,
    readEnvFile: () => ({ UI_LANGUAGE: "en", OPENAI_API_KEY: "sk-env", WHISPER_THREADS: "4" }),
    readSecrets: () => ({ OPENAI_API_KEY: "sk-live", GITHUB_COPILOT_TOKEN: "gho_x", GITHUB_COPILOT_LOGIN: "octo" }),
    secretKeys: SECRET_KEYS,
    readSettings: async () => ({ localStorage: { theme: "dark", openaiApiKey: "sk-ls", lastSyncedAt: "1", mystery: "1" } }),
    startWorker: inProcessWorker(Database),
    appInfo: { version: "1.11.1", commit: null, channel: "test" },
    computerName: "TESTPC",
    osName: "Windows 11",
    ...overrides,
  });
  return { db, Database, engine, jobs, guard, ids, userData, dest };
}

const req = (dest, categories = {}) => ({
  id: newJobId(),
  trigger: "manual",
  destination: dest,
  categories: { history: true, recordings: true, settings: true, logs: true, keys: false, ...categories },
});

async function member(file, name) {
  const reader = ZipReader.open(file);
  try {
    const parts = [];
    await reader.stream(reader.get(name), (b) => parts.push(b));
    return Buffer.concat(parts);
  } finally {
    reader.close();
  }
}

test("a full backup: verified archive, pinned recordings, purged tokens, portable settings, sealed keys", async (t) => {
  const s = await setup(t);
  if (!s) return;
  const progress = [];
  const r = req(s.dest, { keys: true });
  const receipt = await s.engine.run(r, { passphrase: "correct horse battery", onProgress: (p) => progress.push(p.phase) });

  assert.equal(receipt.outcome, "omissions", JSON.stringify(receipt));
  assert.equal(receipt.exitCode, 2);
  assert.deepEqual(receipt.omissionSummary, { "recordings:missing": 1, "settings:skill-changed": 1 });
  assert.ok(progress.includes("snapshot") && progress.includes("writing") && progress.includes("verifying"));
  assert.match(path.basename(receipt.archive), new RegExp(`^OpenWhispr-backup_TESTPC_\\d{4}-\\d{2}-\\d{2}_\\d{6}_${r.id.slice(-4)}\\.zip$`));
  assert.deepEqual(fs.readdirSync(s.dest), [path.basename(receipt.archive)], "no .partial or probe left");
  assert.equal(fs.existsSync(path.join(s.userData, "backups", `.staging-${r.id}`)), false);
  assert.equal(s.guard.isHeld(), false);
  assert.equal(s.jobs.readReceipt(r.id).archive, receipt.archive);

  const { manifest } = await verifyArchive(receipt.archive);
  const paths = manifest.members.map((m) => m.path);
  assert.ok(paths.includes(`recordings/OpenWhispr-2026-12-14-10-00-00-${s.ids[0]}.webm`));
  assert.ok(paths.includes(`recordings/${s.ids[2]}.webm`));
  assert.ok(paths.includes("settings/skills/notes/SKILL.md"));
  assert.ok(!paths.some((p) => p.includes("changed") || p.includes(".staging")));
  assert.deepEqual(
    paths.filter((p) => p.startsWith("logs/")),
    ["logs/debug-a.log"]
  );
  assert.equal(manifest.keys.count, 3);
  assert.equal(manifest.database.rowCounts.google_calendar_tokens, 0);

  const settings = JSON.parse(await member(receipt.archive, "settings/settings.json"));
  assert.deepEqual(settings.localStorage, { theme: "dark" });
  assert.deepEqual(settings.env, { UI_LANGUAGE: "en" });
  assert.deepEqual(settings.unknown, ["localStorage:mystery"]);

  const keys = await openKeys(await member(receipt.archive, "keys/keys.enc"), "correct horse battery");
  assert.deepEqual(keys, { OPENAI_API_KEY: "sk-live", GITHUB_COPILOT_TOKEN: "gho_x", GITHUB_COPILOT_LOGIN: "octo" });

  const dbBytes = await member(receipt.archive, "database/transcriptions.db");
  assert.ok(!dbBytes.includes(TOKEN));
  const extracted = path.join(s.userData, "extracted.db");
  fs.writeFileSync(extracted, dbBytes);
  const copy = new s.Database(extracted, { readonly: true });
  try {
    const flags = Object.fromEntries(copy.prepare("SELECT id, has_audio FROM transcriptions").all().map((x) => [x.id, x.has_audio]));
    assert.deepEqual(flags, { [s.ids[0]]: 1, [s.ids[1]]: 1, [s.ids[2]]: 1, [s.ids[3]]: 0, [s.ids[4]]: 0 });
  } finally {
    copy.close();
  }
  // The live database is untouched.
  assert.equal(s.db.prepare("SELECT COUNT(*) FROM google_calendar_tokens").pluck().get(), 1);
  assert.equal(s.db.prepare("SELECT has_audio FROM transcriptions WHERE id = ?").pluck().get(s.ids[3]), 1);
  // Nothing secret anywhere in the archive's bytes.
  const raw = fs.readFileSync(receipt.archive);
  for (const secret of ["sk-live", "sk-env", "sk-ls", "gho_x", TOKEN]) assert.ok(!raw.includes(secret), secret);
});

test("a missing destination fails before anything is held", async (t) => {
  const s = await setup(t);
  if (!s) return;
  const r = req(path.join(s.dest, "absent"));
  const receipt = await s.engine.run(r);
  assert.equal(receipt.outcome, "destination");
  assert.equal(receipt.exitCode, 4);
  assert.equal(receipt.error.code, "BACKUP_DESTINATION_MISSING");
  assert.equal(s.guard.isHeld(), false);
});

test("cancel mid-write leaves no partial file, no staging, no guard", async (t) => {
  const s = await setup(t);
  if (!s) return;
  const controller = new AbortController();
  const r = req(s.dest);
  const receipt = await s.engine.run(r, {
    signal: controller.signal,
    onProgress: (p) => {
      if (p.phase === "writing") controller.abort();
    },
  });
  assert.equal(receipt.outcome, "cancelled");
  assert.equal(receipt.error.code, "BACKUP_CANCELLED");
  assert.deepEqual(fs.readdirSync(s.dest), []);
  assert.equal(fs.existsSync(path.join(s.userData, "backups", `.staging-${r.id}`)), false);
  assert.equal(s.guard.isHeld(), false);
});

test("keys need a passphrase; settings that can't be read are an omission", async (t) => {
  const s = await setup(t, { readSettings: async () => null });
  if (!s) return;
  const noPass = await s.engine.run(req(s.dest, { keys: true }));
  assert.equal(noPass.outcome, "failed");
  assert.equal(noPass.error.code, "KEYS_PASSPHRASE_REQUIRED");
  assert.equal(s.guard.isHeld(), false);

  const receipt = await s.engine.run(req(s.dest, { recordings: false, logs: false }));
  assert.equal(receipt.outcome, "omissions");
  assert.equal(receipt.omissionSummary["settings:settings-unavailable"], 1);
  const { manifest } = await verifyArchive(receipt.archive);
  assert.ok(!manifest.members.some((m) => m.path.startsWith("recordings/")));
});

test("the guard refuses a pinned row's delete while the job runs and lets go after", async (t) => {
  const s = await setup(t);
  if (!s) return;
  let checked = null;
  const r = req(s.dest, { settings: false, logs: false });
  await s.engine.run(r, {
    onProgress: (p) => {
      if (p.phase === "writing" && !checked) {
        checked = Promise.all([s.guard.refusesTranscription(s.ids[0]), s.guard.refusesTranscription(s.ids[4])]);
      }
    },
  });
  assert.deepEqual(await checked, [true, false]);
  assert.equal(await s.guard.refusesTranscription(s.ids[0]), false);
});

test("a log counts as text-free only when its header says so", () => {
  assert.equal(logHasNoText(header(false).trim()), true);
  assert.equal(logHasNoText(header(true).trim()), false);
  assert.equal(logHasNoText("[x] [INFO] System Info {broken"), false);
  assert.equal(logHasNoText("plain line"), false);
});

test("a nightly run records its publication and prunes only its own set's older backups", async (t) => {
  const { createInventory } = require("../../../src/helpers/backup/inventory");
  const invRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-inv-"));
  t.after(() => fs.promises.rm(invRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const inventory = createInventory({ root: invRoot });
  let clock = new Date(2026, 11, 20, 2, 0).getTime();
  const s = await setup(t, { inventory, now: () => new Date((clock += 1000)) });
  if (!s) return;
  const SET = "nightly-0123456789abcdef0123456789abcdef";
  const retention = { daily: 1, weekly: 0, monthly: 0, capBytes: null };

  const first = await s.engine.run({ ...req(s.dest), trigger: "scheduled", setId: SET }, { retention });
  assert.equal(first.exitCode, 2, "the setup's missing recording and changed skill don't degrade it");
  assert.equal(first.degraded, false);
  assert.deepEqual(first.pruned, []);
  fs.copyFileSync(first.archive, path.join(s.dest, "copy-of-first.zip"));
  const manual = await s.engine.run(req(s.dest));
  assert.equal(manual.pruned, undefined);

  const second = await s.engine.run({ ...req(s.dest), trigger: "scheduled", setId: SET }, { retention });
  assert.deepEqual(second.pruned, [{ file: path.basename(first.archive), reason: "count" }]);
  assert.equal(fs.existsSync(first.archive), false);
  assert.ok(fs.existsSync(path.join(s.dest, "copy-of-first.zip")), "a copy isn't ours to delete");
  assert.ok(fs.existsSync(manual.archive), "manual backups are never pruned");
  assert.deepEqual(
    inventory.publications().map((p) => p.jobId).sort(),
    [manual.id, second.id].sort()
  );
  const record = inventory.publications().find((p) => p.jobId === second.id);
  assert.equal(record.snapshotAt, second.snapshotAt);
  assert.deepEqual(record.categories, ["history", "recordings", "settings", "logs"]);
  assert.deepEqual(record.omissions.sort(), ["missing", "skill-changed"]);

  const status = JSON.parse(fs.readFileSync(path.join(s.dest, `OpenWhispr-backup-status_${SET}.json`), "utf8"));
  assert.equal(status.lastRun.jobId, second.id);
});

test("a degraded nightly run prunes nothing", async (t) => {
  const { createInventory } = require("../../../src/helpers/backup/inventory");
  const invRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-inv-"));
  t.after(() => fs.promises.rm(invRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const inventory = createInventory({ root: invRoot });
  let unreadable = false;
  const s = await setup(t, {
    inventory,
    readSettings: async () => (unreadable ? null : { localStorage: { theme: "dark" } }),
  });
  if (!s) return;
  const SET = "nightly-0123456789abcdef0123456789abcdef";
  const retention = { daily: 1, weekly: 0, monthly: 0, capBytes: null };
  const first = await s.engine.run({ ...req(s.dest), trigger: "scheduled", setId: SET }, { retention });
  unreadable = true;
  const second = await s.engine.run({ ...req(s.dest), trigger: "scheduled", setId: SET }, { retention });
  assert.equal(second.degraded, true);
  assert.deepEqual(second.pruned, []);
  assert.ok(fs.existsSync(first.archive));
});
