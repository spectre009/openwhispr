const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const plan = require("../../../src/helpers/backup/restorePlan");
const { createJournalStore, undoItems } = require("../../../src/helpers/backup/restoreJournal");
const { openBoundArchive, unpackMembers } = require("../../../src/helpers/backup/restoreUnpack");
const { ZipWriter } = require("../../../src/helpers/backup/zip64");
const { buildManifest } = require("../../../src/helpers/backup/manifest");

function tempDir(t, prefix = "ow-restore-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  return dir;
}

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function manifestFields(files, overrides = {}) {
  return {
    jobId: "job_0123456789",
    createdAt: "2026-12-15T10:00:00.000Z",
    trigger: "scheduled",
    app: { version: "1.11.1", commit: "a6ca5172", channel: "selfhost-stable" },
    source: { computer: "cerberus-x", os: "Windows 11" },
    categories: { history: true, recordings: true, settings: true, logs: true, keys: true },
    database: {
      userVersion: 5,
      tables: { transcriptions: ["id"] },
      rowCounts: { transcriptions: 1 },
    },
    keys: { count: 2 },
    members: Object.entries(files).map(([p, b]) => ({
      path: p,
      bytes: b.length,
      sha256: sha(b),
      mtimeMs: 1_700_000_000_000,
    })),
    ...overrides,
  };
}

const FILES = {
  "README.txt": Buffer.from("readme"),
  "database/transcriptions.db": Buffer.from("SQLite format 3\0 fake"),
  "settings/settings.json": Buffer.from('{"localStorage":{},"env":{}}'),
  "settings/skills/notes/SKILL.md": Buffer.from("---\nname: notes\n---\n"),
  "recordings/OpenWhispr-1.webm": crypto.randomBytes(300_000),
  "logs/debug-2026-12-14T01-00-00.log": Buffer.from("System Info\n"),
  "keys/keys.enc": Buffer.from("sealed"),
};

function writeArchive(dir, manifest, files = FILES) {
  const file = path.join(dir, "backup.zip");
  const w = ZipWriter.create(file);
  const bytes = Buffer.from(JSON.stringify(manifest));
  w.addBytes("manifest.json", bytes);
  for (const [p, b] of Object.entries(files))
    w.addBytes(p, b, { store: p.startsWith("recordings/") });
  w.close();
  return { file, digest: sha(bytes) };
}

// ── restorePlan ──────────────────────────────────────────────────────────────

test("categories: everything restorable by default; logs never; recordings need history", () => {
  const m = buildManifest(manifestFields(FILES));
  assert.deepEqual(plan.resolveCategories(m).categories, {
    history: true,
    recordings: true,
    settings: true,
    keys: true,
  });
  assert.match(plan.resolveCategories(m, ["logs"]).error, /logs aren't restored/);
  assert.match(plan.resolveCategories(m, ["recordings"]).error, /only together with history/);
  assert.match(plan.resolveCategories(m, ["nope"]).error, /unknown category/);
  assert.deepEqual(plan.resolveCategories(m, ["keys"]).categories, {
    history: false,
    recordings: false,
    settings: false,
    keys: true,
  });
});

test("settings that weren't captured are absent, not empty", () => {
  const files = { ...FILES };
  delete files["settings/settings.json"];
  const m = buildManifest(
    manifestFields(files, {
      omissions: [{ category: "settings", reason: "settings-unavailable" }],
    })
  );
  assert.equal(plan.availableCategories(m).settings, false);
  assert.equal(plan.resolveCategories(m).categories.settings, false);
  assert.match(plan.resolveCategories(m, ["settings"]).error, /weren't captured/);
});

test("members map into staging only for the chosen categories; skills need history and settings", () => {
  const all = { history: true, recordings: true, settings: true, keys: true };
  assert.equal(plan.unpackPathFor("database/transcriptions.db", all), "unpacked/transcriptions.db");
  assert.equal(plan.unpackPathFor("recordings/a.webm", all), "install/audio/a.webm");
  assert.equal(plan.unpackPathFor("settings/skills/x/SKILL.md", all), "install/skills/x/SKILL.md");
  assert.equal(plan.unpackPathFor("logs/debug-x.log", all), null);
  assert.equal(plan.unpackPathFor("README.txt", all), null);
  const settingsOnly = { history: false, recordings: false, settings: true, keys: false };
  assert.equal(plan.unpackPathFor("settings/skills/x/SKILL.md", settingsOnly), null);
  assert.equal(
    plan.unpackPathFor("settings/settings.json", settingsOnly),
    "unpacked/settings.json"
  );
});

test("items: key files one by one (never the folder), .env for keys-only too", () => {
  const items = plan.planItems({
    categories: { history: false, recordings: false, settings: false, keys: true },
    dbFileName: "transcriptions.db",
    secretKeys: ["A_KEY", "B_KEY"],
    keyNames: ["A_KEY"],
  });
  assert.deepEqual(
    items.map((i) => [i.target, i.source]),
    [
      [".env", "install/.env"],
      ["secure-keys/A_KEY.enc", "install/secure-keys/A_KEY.enc"],
      ["secure-keys/B_KEY.enc", null],
    ]
  );
  const full = plan.planItems({
    categories: { history: true, recordings: false, settings: true, keys: false },
    dbFileName: "transcriptions-dev.db",
    secretKeys: [],
  });
  assert.deepEqual(
    full.map((i) => i.target),
    [
      "transcriptions-dev.db",
      "transcriptions-dev.db-wal",
      "transcriptions-dev.db-shm",
      "audio",
      ".env",
      "skills",
      "skill-versions",
    ]
  );
});

test(".env merge replaces portable keys only and keeps the Copilot login with its token", () => {
  const { env, dropped } = plan.mergeEnv({
    current: {
      DICTATION_KEY: "F8",
      PANEL_START_POSITION: "bottom-right",
      WHISPER_VULKAN_DEVICE: "1",
      BACKUP_DESTINATION: "E:\\Backups",
      GITHUB_COPILOT_LOGIN: "old",
    },
    backupEnv: { DICTATION_KEY: "F9", WHISPER_VULKAN_DEVICE: "0", BAD: "x", UI_LANGUAGE: "a\nb" },
    secretKeys: [],
    copilotLogin: "octo",
  });
  assert.equal(env.DICTATION_KEY, "F9");
  assert.equal(env.PANEL_START_POSITION, undefined, "portable keys the backup lacks go");
  assert.equal(env.WHISPER_VULKAN_DEVICE, "1", "device keys stay");
  assert.equal(env.BACKUP_DESTINATION, "E:\\Backups", "schedule keys stay");
  assert.equal(env.GITHUB_COPILOT_LOGIN, "octo");
  assert.equal(env.UI_LANGUAGE, undefined, "multi-line values are refused");
  assert.equal(dropped, 3);
  const keysOnly = plan.mergeEnv({ current: { DICTATION_KEY: "F8" }, copilotLogin: null });
  assert.deepEqual(keysOnly.env, { DICTATION_KEY: "F8" });
  const text = plan.serializeEnv({ B: "2", A: "1", DICTATION_KEY: "F9" }, ["DICTATION_KEY"]);
  assert.equal(text, "# OpenWhispr Environment Variables\nDICTATION_KEY=F9\nA=1\nB=2\n");
});

test("localStorage plan: portable keys replaced, device/session kept, cursors cleared and sync held", () => {
  const p = plan.planLocalStorage({
    currentNames: ["uiLanguage", "lastSyncedAt.notes", "lastSyncedAt", "isSignedIn", "zzUnknown"],
    backupLocal: { uiLanguage: "de", theme: "dark", isSignedIn: "true", big: "x".repeat(10) },
    historyReplaced: true,
  });
  assert.deepEqual(p.set, { uiLanguage: "de", theme: "dark", [plan.SYNC_HOLD_KEY]: "1" });
  assert.deepEqual(p.remove, ["lastSyncedAt", "lastSyncedAt.notes"]);
  assert.ok(p.save.includes("lastSyncedAt.notes") && p.save.includes(plan.SYNC_HOLD_KEY));
  assert.ok(!p.save.includes("isSignedIn"));
  assert.equal(p.dropped, 2);
  const noHistory = plan.planLocalStorage({
    currentNames: ["lastSyncedAt.notes"],
    backupLocal: {},
  });
  assert.deepEqual(noHistory.remove, []);
  assert.deepEqual(noHistory.set, {});
});

test("keys: only known secret names and the Copilot login", () => {
  const { values, dropped } = plan.filterKeyValues(
    { OPENAI_API_KEY: "sk", GITHUB_COPILOT_LOGIN: "octo", EVIL: "x", EMPTY_KEY: "" },
    ["OPENAI_API_KEY", "EMPTY_KEY"]
  );
  assert.deepEqual(values, { OPENAI_API_KEY: "sk", GITHUB_COPILOT_LOGIN: "octo" });
  assert.equal(dropped, 2);
});

test("schema: extra tables or columns are newer; missing or different objects unexpected", () => {
  const blank = {
    tables: { t: ["id", "a"], u: ["id"] },
    triggers: { tr: "CREATE TRIGGER tr" },
    views: {},
    indexes: { ix: "CREATE INDEX ix" },
  };
  assert.deepEqual(plan.compareSchemas(structuredClone(blank), blank), {
    newer: [],
    unexpected: [],
  });
  const staged = structuredClone(blank);
  staged.tables.t.push("b");
  staged.tables.v = ["id"];
  staged.triggers.tr2 = "x";
  const r = plan.compareSchemas(staged, blank);
  assert.deepEqual(r.newer.sort(), ["column t.b", "table v", "trigger tr2"]);
  const broken = structuredClone(blank);
  delete broken.tables.u;
  broken.indexes.ix = "CREATE INDEX ix2";
  assert.deepEqual(plan.compareSchemas(broken, blank).unexpected.sort(), [
    "different index ix",
    "missing table u",
  ]);
});

// ── restoreUnpack ────────────────────────────────────────────────────────────

test("unpack: the confirmed archive's taken members land in staging with their dates", async (t) => {
  const dir = tempDir(t);
  const m = buildManifest(manifestFields(FILES));
  const { file, digest } = writeArchive(dir, m);
  const staging = path.join(dir, "staging");
  const { reader, manifest } = await openBoundArchive(file, digest);
  try {
    const categories = { history: true, recordings: true, settings: false, keys: false };
    const progress = [];
    const r = await unpackMembers({
      reader,
      manifest,
      stagingDir: staging,
      targetFor: (p) => plan.unpackPathFor(p, categories),
      onProgress: (p) => progress.push(p),
    });
    assert.equal(r.files, Object.keys(FILES).length);
    assert.equal(r.extracted, 2);
    const audio = path.join(staging, "install", "audio", "OpenWhispr-1.webm");
    assert.deepEqual(fs.readFileSync(audio), FILES["recordings/OpenWhispr-1.webm"]);
    assert.equal(Math.round(fs.statSync(audio).mtimeMs), 1_700_000_000_000);
    assert.ok(!fs.existsSync(path.join(staging, "unpacked", "settings.json")));
    assert.equal(progress.at(-1).doneFiles, progress.at(-1).totalFiles);
  } finally {
    reader.close();
  }
});

test("unpack: a changed archive, a corrupt member and a write failure are refused", async (t) => {
  const dir = tempDir(t);
  const m = buildManifest(manifestFields(FILES));
  const { file } = writeArchive(dir, m);
  await assert.rejects(openBoundArchive(file, "0".repeat(64)), (e) => e.code === "BACKUP_CHANGED");

  // Same manifest, one member's bytes differ (its size kept): the hash catches it.
  const tampered = { ...FILES, "README.txt": Buffer.from("README") };
  const dir2 = tempDir(t);
  const bad = writeArchive(dir2, m, tampered);
  const opened = await openBoundArchive(bad.file, bad.digest);
  await assert.rejects(
    unpackMembers({
      ...opened,
      stagingDir: path.join(dir2, "s"),
      targetFor: () => null,
    }),
    (e) => e.code === "BACKUP_MEMBER_CORRUPT"
  );
  opened.reader.close();

  // A sink that fails mid-inflate ends the pass instead of hanging.
  const big = { ...FILES, "settings/settings.json": crypto.randomBytes(3 * 1024 * 1024) };
  const dir3 = tempDir(t);
  const bm = buildManifest(manifestFields(big));
  const b = writeArchive(dir3, bm, big);
  const o3 = await openBoundArchive(b.file, b.digest);
  let writes = 0;
  const failingFs = {
    ...fs,
    writeSync: (...args) => {
      if (++writes > 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return fs.writeSync(...args);
    },
  };
  await assert.rejects(
    unpackMembers({
      ...o3,
      fs: failingFs,
      stagingDir: path.join(dir3, "s"),
      targetFor: (p) => (p === "settings/settings.json" ? "unpacked/settings.json" : null),
    }),
    (e) => e.code === "ENOSPC"
  );
  o3.reader.close();
});

// ── restoreJournal ───────────────────────────────────────────────────────────

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

function readTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else out[rel] = fs.readFileSync(path.join(dir, e.name), "utf8");
    }
  };
  walk(root, "");
  return out;
}

const ORIGINAL = {
  "transcriptions.db": "old db",
  "transcriptions.db-wal": "old wal",
  "audio/old.webm": "old audio",
  ".env": "OLD=1\n",
  "secure-keys/A_KEY.enc": "old A",
  "secure-keys/master-key-backup.enc": "master",
  "secure-keys/.migrated": "",
  "other.txt": "untouched",
};
const STAGED = {
  "install/transcriptions.db": "new db",
  "install/audio/new.webm": "new audio",
  "install/.env": "NEW=1\n",
  "install/secure-keys/A_KEY.enc": "new A",
  "install/secure-keys/B_KEY.enc": "new B",
};
const RESTORED = {
  "transcriptions.db": "new db",
  "audio/new.webm": "new audio",
  ".env": "NEW=1\n",
  "secure-keys/A_KEY.enc": "new A",
  "secure-keys/B_KEY.enc": "new B",
  "secure-keys/master-key-backup.enc": "master",
  "secure-keys/.migrated": "",
  "other.txt": "untouched",
};

function setup(t, original = ORIGINAL) {
  const root = tempDir(t, "ow-journal-");
  const roots = {
    userData: path.join(root, "ud"),
    staging: path.join(root, "staging"),
    originals: path.join(root, "originals"),
  };
  writeTree(roots.userData, original);
  writeTree(roots.staging, STAGED);
  const items = plan
    .planItems({
      categories: { history: true, recordings: true, settings: true, keys: true },
      dbFileName: "transcriptions.db",
      secretKeys: ["A_KEY", "B_KEY", "C_KEY"],
      keyNames: ["A_KEY", "B_KEY"],
    })
    .filter((i) => !i.target.startsWith("skill"));
  const state = { version: 1, phase: "replacing", roots, items };
  return { root, roots, state, journalPath: path.join(root, "journal.json") };
}

// The journal's file system, failing on the n-th mutation.
function crashingFs(n) {
  let count = 0;
  const tick = () => {
    if (++count === n) throw Object.assign(new Error("crash"), { code: "CRASH" });
  };
  return {
    ...fs,
    renameSync: (...a) => (tick(), fs.renameSync(...a)),
    openSync: (...a) => (tick(), fs.openSync(...a)),
    rmSync: (...a) => (tick(), fs.rmSync(...a)),
  };
}

test("journal: a full replace swaps exactly the items and keeps the originals", async (t) => {
  const { roots, state, journalPath } = setup(t);
  const store = createJournalStore({ journalPath });
  await store.replaceItems(state);
  const ud = readTree(roots.userData);
  delete ud["transcriptions.db-wal"];
  assert.deepEqual(ud, RESTORED);
  assert.deepEqual(readTree(roots.originals), {
    "transcriptions.db": "old db",
    "transcriptions.db-wal": "old wal",
    "audio/old.webm": "old audio",
    ".env": "OLD=1\n",
    "secure-keys/A_KEY.enc": "old A",
  });
  assert.equal(
    store.read().items.every((i) => i.state === "installed"),
    true
  );
});

test("journal: a crash at any step rolls back to the exact original profile", async (t) => {
  for (const original of [ORIGINAL, { "other.txt": "fresh profile" }]) {
    for (let n = 1; ; n++) {
      const { roots, state, journalPath } = setup(t, original);
      const crashing = createJournalStore({ journalPath, fs: crashingFs(n), retryMs: 0 });
      let crashed = false;
      try {
        await crashing.replaceItems(state);
      } catch (error) {
        assert.equal(error.code, "CRASH");
        crashed = true;
      }
      // A later launch reads the record and rolls back; a crash during that is resumed too.
      const store = createJournalStore({ journalPath });
      let recorded = store.read() ?? structuredClone(state);
      for (let m = 1; ; m++) {
        try {
          await createJournalStore({ journalPath, fs: crashingFs(m), retryMs: 0 }).rollbackItems(
            recorded
          );
          break;
        } catch (error) {
          assert.equal(error.code, "CRASH");
          recorded = store.read() ?? recorded;
        }
      }
      await store.rollbackItems(store.read() ?? recorded);
      assert.deepEqual(readTree(roots.userData), original, `crash at step ${n}`);
      if (!crashed) break;
    }
  }
});

test("journal: Undo puts the originals back, and a crashed Undo rolls back without losing them", async (t) => {
  for (let n = 1; ; n++) {
    const { root, roots, state, journalPath } = setup(t);
    await createJournalStore({ journalPath }).replaceItems(state);
    const undoState = {
      version: 1,
      phase: "replacing",
      roots: {
        userData: roots.userData,
        staging: roots.originals,
        originals: path.join(root, "undone"),
      },
      items: undoItems(state),
    };
    const undoPath = path.join(root, "undo.json");
    let crashed = false;
    try {
      await createJournalStore({
        journalPath: undoPath,
        fs: crashingFs(n),
        retryMs: 0,
      }).replaceItems(undoState);
    } catch (error) {
      assert.equal(error.code, "CRASH");
      crashed = true;
    }
    const store = createJournalStore({ journalPath: undoPath });
    if (!crashed) {
      assert.deepEqual(readTree(roots.userData), ORIGINAL);
      assert.equal(readTree(path.join(root, "undone"))["audio/new.webm"], "new audio");
      break;
    }
    await store.rollbackItems(store.read() ?? undoState);
    const ud = readTree(roots.userData);
    delete ud["transcriptions.db-wal"];
    assert.deepEqual(ud, RESTORED, `undo crash at step ${n}`);
    assert.equal(readTree(roots.originals)["audio/old.webm"], "old audio");
  }
});

test("journal: a write waits out a reader holding the record open, then gives up", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-journal-eperm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, "restore-journal.json");
  let failures = 2;
  let slept = 0;
  const flaky = {
    ...fs,
    renameSync: (from, to) => {
      if (failures-- > 0)
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return fs.renameSync(from, to);
    },
  };
  const store = createJournalStore({ fs: flaky, journalPath, sleepSync: () => (slept += 1) });
  store.write({ version: 1, items: [], roots: {}, phase: "replacing" });
  assert.equal(JSON.parse(fs.readFileSync(journalPath, "utf8")).phase, "replacing");
  assert.equal(slept, 2);

  failures = Infinity;
  const stuck = createJournalStore({ fs: flaky, journalPath, retryMs: 0, sleepSync: () => {} });
  assert.throws(() => stuck.write({ version: 1, items: [], roots: {}, phase: "replaced" }), {
    code: "EPERM",
  });
  assert.equal(JSON.parse(fs.readFileSync(journalPath, "utf8")).phase, "replacing");
});
