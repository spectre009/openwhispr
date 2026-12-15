const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  createRestoreRunner,
  createProgress,
  parseSessionArgs,
} = require("../../../src/helpers/backup/restoreSession");
const { EXIT, SYNC_HOLD_KEY } = require("../../../src/helpers/backup/restorePlan");
const { ZipWriter } = require("../../../src/helpers/backup/zip64");
const { buildManifest } = require("../../../src/helpers/backup/manifest");
const { sealKeys, openKeys } = require("../../../src/helpers/backup/keysBundle");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const PASS = "correct horse battery";
const SECRET_KEYS = ["OPENAI_API_KEY", "GROQ_API_KEY", "GITHUB_COPILOT_TOKEN"];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-restore-run-"));
  t.after(() =>
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  return dir;
}

async function makeArchive(dir, { keys = true } = {}) {
  const settings = {
    schema: "openwhispr-settings/v1",
    localStorage: { uiLanguage: "de", theme: "dark", isSignedIn: "true" },
    env: { DICTATION_KEY: "F9", WHISPER_VULKAN_DEVICE: "0" },
    unknown: [],
  };
  const files = {
    "README.txt": Buffer.from("readme"),
    "settings/settings.json": Buffer.from(JSON.stringify(settings)),
  };
  if (keys) {
    files["keys/keys.enc"] = await sealKeys(
      { OPENAI_API_KEY: "sk-backup", GITHUB_COPILOT_TOKEN: "gho_x", GITHUB_COPILOT_LOGIN: "octo" },
      PASS
    );
  }
  const manifest = buildManifest({
    jobId: "job_0123456789",
    createdAt: "2026-12-15T10:00:00.000Z",
    trigger: "manual",
    app: { version: "1.11.1", commit: null, channel: "selfhost-stable" },
    source: { computer: "cerberus-x", os: "Windows 11" },
    categories: { history: false, recordings: false, settings: true, logs: false, keys },
    keys: keys ? { count: 3 } : null,
    members: Object.entries(files).map(([p, b]) => ({
      path: p,
      bytes: b.length,
      sha256: sha(b),
      mtimeMs: 1,
    })),
  });
  const file = path.join(dir, "backup.zip");
  const w = ZipWriter.create(file);
  const mbytes = Buffer.from(JSON.stringify(manifest));
  w.addBytes("manifest.json", mbytes);
  for (const [p, b] of Object.entries(files)) w.addBytes(p, b);
  w.close();
  return { file, digest: sha(mbytes) };
}

// localStorage that outlives a "process" (like the real LevelDB), and a key store.
function fakeWorld(userData, { failApply = false } = {}) {
  const storage = new Map([
    ["uiLanguage", "en"],
    ["agentName", "Buddy"],
    ["lastSyncedAt.notes", "2026-12-01"],
    ["isSignedIn", "false"],
  ]);
  const secretCrypto = {
    isAvailable: () => true,
    encrypt: (v) => Buffer.from(`enc:${v}`),
    decrypt: (b) => {
      const s = b.toString();
      if (!s.startsWith("enc:")) throw new Error("bad key");
      return { value: s.slice(4) };
    },
  };
  const deps = () => ({
    fs,
    userData,
    dbFileName: "transcriptions.db",
    secretKeys: SECRET_KEYS,
    persistedKeys: ["DICTATION_KEY", "GITHUB_COPILOT_LOGIN"],
    parseEnv: (text) =>
      Object.fromEntries(
        text
          .split("\n")
          .filter((l) => l && !l.startsWith("#"))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
      ),
    openStorage: async () => ({
      names: async () => [...storage.keys()],
      values: async (keys) => Object.fromEntries(keys.map((k) => [k, storage.get(k) ?? null])),
      apply: async ({ remove, set }) => {
        if (failApply) throw new Error("renderer gone");
        for (const k of remove) storage.delete(k);
        for (const [k, v] of Object.entries(set)) storage.set(k, v);
      },
      close: async () => {},
    }),
    openDatabase: () => {
      throw new Error("no database in these tests");
    },
    openSqlite: () => {
      throw new Error("no database in these tests");
    },
    secretCrypto,
    openKeys,
    freeBytes: () => Infinity,
    retryMs: 0,
  });
  return { storage, deps };
}

function seedProfile(userData) {
  fs.mkdirSync(path.join(userData, "secure-keys"), { recursive: true });
  fs.writeFileSync(path.join(userData, ".env"), "DICTATION_KEY=F8\nWHISPER_VULKAN_DEVICE=1\n");
  fs.writeFileSync(path.join(userData, "secure-keys", "GROQ_API_KEY.enc"), "enc:gsk-old");
  fs.writeFileSync(path.join(userData, "secure-keys", "master-key-backup.enc"), "master");
}

function runner(world, out, kind = "restore") {
  const progress = createProgress(fs, path.join(out, "progress.json"), {
    kind,
    phases: ["check", "database", "prepare", "replace", "settings", "verify"],
    now: () => new Date(),
    minIntervalMs: 0,
  });
  return createRestoreRunner({ ...world.deps(), progress });
}

test("settings and keys restore: apply, then a fresh process checks and commits", async (t) => {
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  seedProfile(userData);
  const world = fakeWorld(userData);
  const { file, digest } = await makeArchive(dir);

  const applied = await runner(world, dir).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: null,
    passphrase: PASS,
  });
  assert.equal(applied.code, EXIT.CONTINUE, applied.message);
  const done = await runner(world, dir).resume();
  assert.equal(done.code, EXIT.OK, done.message);

  const env = fs.readFileSync(path.join(userData, ".env"), "utf8");
  assert.match(env, /^DICTATION_KEY=F9$/m);
  assert.match(env, /^WHISPER_VULKAN_DEVICE=1$/m, "device keys stay");
  assert.match(env, /^GITHUB_COPILOT_LOGIN=octo$/m);
  const keyFile = (n) => path.join(userData, "secure-keys", `${n}.enc`);
  assert.equal(fs.readFileSync(keyFile("OPENAI_API_KEY"), "utf8"), "enc:sk-backup");
  assert.equal(fs.readFileSync(keyFile("GITHUB_COPILOT_TOKEN"), "utf8"), "enc:gho_x");
  assert.ok(!fs.existsSync(keyFile("GROQ_API_KEY")), "keys are replaced as a set");
  assert.equal(
    fs.readFileSync(path.join(userData, "secure-keys", "master-key-backup.enc"), "utf8"),
    "master"
  );
  assert.equal(world.storage.get("uiLanguage"), "de");
  assert.equal(world.storage.get("agentName"), undefined, "portable keys the backup lacks go");
  assert.equal(world.storage.get("isSignedIn"), "false", "session keys stay");
  assert.equal(world.storage.get(SYNC_HOLD_KEY), undefined, "no hold without History");
  assert.equal(world.storage.get("lastSyncedAt.notes"), "2026-12-01");

  const state = JSON.parse(fs.readFileSync(path.join(userData, "restore-state.json"), "utf8"));
  assert.equal(state.from.computer, "cerberus-x");
  assert.equal(state.counts.keys, 3, "two keys and the Copilot login, as the backup counts them");
  assert.ok(!fs.existsSync(path.join(userData, "restore-journal.json")));
  assert.ok(!fs.existsSync(path.join(userData, "restore-staging")));
});

test("a wrong passphrase and a changed archive are refused with nothing changed", async (t) => {
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  seedProfile(userData);
  const before = fs.readFileSync(path.join(userData, ".env"), "utf8");
  const world = fakeWorld(userData);
  const { file, digest } = await makeArchive(dir);
  const wrong = await runner(world, dir).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: null,
    passphrase: "nope nope nope",
  });
  assert.equal(wrong.code, EXIT.REFUSED);
  assert.match(wrong.message, /wrong passphrase/);
  const changed = await runner(world, dir).apply({
    job: "job12345679",
    zip: file,
    digest: "0".repeat(64),
    include: null,
    passphrase: PASS,
  });
  assert.equal(changed.code, EXIT.REFUSED);
  assert.equal(fs.readFileSync(path.join(userData, ".env"), "utf8"), before);
  assert.equal(world.storage.get("uiLanguage"), "en");
  assert.ok(!fs.existsSync(path.join(userData, "restore-staging", "job12345678")));
});

test("settings that fail to apply roll everything back", async (t) => {
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  seedProfile(userData);
  const before = fs.readFileSync(path.join(userData, ".env"), "utf8");
  const world = fakeWorld(userData, { failApply: true });
  const { file, digest } = await makeArchive(dir);
  const r = await runner(world, dir).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: ["settings"],
    passphrase: null,
  });
  assert.equal(r.code, EXIT.ROLLED_BACK);
  assert.equal(fs.readFileSync(path.join(userData, ".env"), "utf8"), before);
  assert.ok(!fs.existsSync(path.join(userData, "restore-journal.json")));
});

test("a launch after an interrupted replace rolls back; settings that didn't stick roll back", async (t) => {
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  seedProfile(userData);
  const before = fs.readFileSync(path.join(userData, ".env"), "utf8");
  const world = fakeWorld(userData);
  const { file, digest } = await makeArchive(dir);
  await runner(world, dir).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: null,
    passphrase: PASS,
  });
  // The settings "didn't reach the disk": the next process reads the old value.
  world.storage.set("uiLanguage", "en");
  const r = await runner(world, dir).resume();
  assert.equal(r.code, EXIT.ROLLED_BACK);
  assert.equal(fs.readFileSync(path.join(userData, ".env"), "utf8"), before);
  assert.equal(
    fs.readFileSync(path.join(userData, "secure-keys", "GROQ_API_KEY.enc"), "utf8"),
    "enc:gsk-old"
  );
  assert.equal(world.storage.get("agentName"), "Buddy");

  // Crash right after the replace (journal phase "replaced").
  const bDir = path.join(dir, "b");
  fs.mkdirSync(bDir);
  const { file: f2, digest: d2 } = await makeArchive(bDir);
  const j = path.join(userData, "restore-journal.json");
  const r2 = runner(world, dir);
  const applied = await r2.apply({
    job: "job22345678",
    zip: f2,
    digest: d2,
    include: ["keys"],
    passphrase: PASS,
  });
  assert.equal(applied.code, EXIT.CONTINUE);
  const state = JSON.parse(fs.readFileSync(j, "utf8"));
  state.phase = "replaced";
  state.localStorage = null;
  fs.writeFileSync(j, JSON.stringify(state));
  const back = await runner(world, dir).resume();
  assert.equal(back.code, EXIT.INTERRUPTED);
  assert.equal(
    fs.readFileSync(path.join(userData, "secure-keys", "GROQ_API_KEY.enc"), "utf8"),
    "enc:gsk-old"
  );
  assert.equal(fs.readFileSync(path.join(userData, ".env"), "utf8"), before);
});

test("Undo brings the previous profile back, settings included", async (t) => {
  const dir = tempDir(t);
  const userData = path.join(dir, "ud");
  seedProfile(userData);
  const before = fs.readFileSync(path.join(userData, ".env"), "utf8");
  const world = fakeWorld(userData);
  const storageBefore = new Map(world.storage);
  const { file, digest } = await makeArchive(dir);
  await runner(world, dir).apply({
    job: "job12345678",
    zip: file,
    digest,
    include: null,
    passphrase: PASS,
  });
  assert.equal((await runner(world, dir).resume()).code, EXIT.OK);

  const u = await runner(world, dir, "undo").undo({ job: "undo12345678" });
  assert.equal(u.code, EXIT.CONTINUE, u.message);
  assert.equal((await runner(world, dir, "undo").resume()).code, EXIT.OK);
  assert.equal(fs.readFileSync(path.join(userData, ".env"), "utf8"), before);
  assert.equal(
    fs.readFileSync(path.join(userData, "secure-keys", "GROQ_API_KEY.enc"), "utf8"),
    "enc:gsk-old"
  );
  assert.ok(!fs.existsSync(path.join(userData, "secure-keys", "OPENAI_API_KEY.enc")));
  assert.deepEqual(new Map(world.storage), storageBefore);
  assert.ok(!fs.existsSync(path.join(userData, "restore-state.json")));
  const second = await runner(world, dir, "undo").undo({ job: "undo22345678" });
  assert.equal(second.code, EXIT.REFUSED);
});

test("session arguments", () => {
  assert.equal(parseSessionArgs(["x", "--backup"]), null);
  const a = parseSessionArgs([
    "exe",
    "--restore-session",
    "--job",
    "job12345678",
    "--manifest-sha256",
    "ab",
    "--include",
    "history,keys",
    "--keys",
    "--out",
    "C:\\t",
    "D:\\b.zip",
  ]);
  assert.deepEqual(
    { mode: a.mode, job: a.job, include: a.include, keys: a.keys, zip: a.zip, invalid: a.invalid },
    {
      mode: "apply",
      job: "job12345678",
      include: ["history", "keys"],
      keys: true,
      zip: "D:\\b.zip",
      invalid: undefined,
    }
  );
  assert.match(parseSessionArgs(["exe", "--restore-session", "--job", "x"]).invalid, /bad --job/);
  assert.equal(parseSessionArgs(["exe", "--restore-session", "--resume"]).mode, "resume");
});
