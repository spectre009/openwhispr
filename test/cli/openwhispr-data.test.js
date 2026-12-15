const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const { ZipWriter } = require("../../src/helpers/backup/zip64");
const { buildManifest } = require("../../src/helpers/backup/manifest");
const { main, appLauncher, childEnv, backupUserData } = require("../../src/cli/openwhispr-data");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-cli-"));
  t.after(() =>
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  return dir;
}

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const FILES = {
  "README.txt": Buffer.from("readme"),
  "database/transcriptions.db": Buffer.from("SQLite format 3\0 fake"),
  "settings/settings.json": Buffer.from('{"localStorage":{},"env":{}}'),
  "recordings/OpenWhispr-1.webm": crypto.randomBytes(3000),
  "recordings/OpenWhispr-2.webm": crypto.randomBytes(2000),
  "logs/debug-2026-12-14T01-00-00.log": Buffer.from("System Info\n"),
};

function writeBackup(dir, name, { files = FILES, tamper = null, omissions = [] } = {}) {
  const manifest = buildManifest({
    jobId: "job_0123456789",
    createdAt: "2026-12-14T10:00:00.000Z",
    trigger: "cli",
    app: { version: "1.11.1", commit: "601918d3dabcdef", channel: "selfhost-stable" },
    source: { computer: "DESKTOP-ABC", os: "Windows 11" },
    categories: { history: true, recordings: true, settings: true, logs: true, keys: false },
    database: {
      userVersion: 5,
      tables: { transcriptions: ["id"] },
      rowCounts: { transcriptions: 42 },
    },
    members: Object.entries(files).map(([p, b]) => ({
      path: p,
      bytes: b.length,
      sha256: sha(b),
      mtimeMs: 1,
    })),
    omissions,
  });
  const file = path.join(dir, name);
  const w = ZipWriter.create(file);
  w.addBytes("manifest.json", Buffer.from(JSON.stringify(manifest)));
  for (const [p, b] of Object.entries(tamper ?? files))
    w.addBytes(p, b, { store: p.startsWith("recordings/") });
  w.close();
  return file;
}

function capture() {
  const lines = { out: [], err: [] };
  return {
    lines,
    deps: { out: (l) => lines.out.push(l), err: (l) => lines.err.push(l) },
  };
}

test("verify checks every file and summarizes the backup", async (t) => {
  const dir = tempDir(t);
  const file = writeBackup(dir, "OpenWhispr-backup_DESKTOP-ABC_2026-12-14_100000_abcd.zip", {
    omissions: [
      { category: "recordings", reason: "missing" },
      { category: "recordings", reason: "missing" },
    ],
  });
  const { lines, deps } = capture();
  assert.equal(await main(["verify", file], deps), 0);
  assert.match(lines.out[0], /^OK {2}/);
  const text = lines.out.join("\n");
  assert.match(text, /on DESKTOP-ABC \(OpenWhispr 1\.11\.1, commit 601918d3d\)/);
  assert.match(text, /Contains {2}history, recordings, settings, logs \(6 files,/);
  assert.match(text, /42 dictations, 2 recordings, 1 log file$/m);
  assert.match(text, /Left out {2}recordings: missing \(2\)/);
});

test("verify fails on a damaged backup, and without a file", async (t) => {
  const dir = tempDir(t);
  const tampered = { ...FILES, "recordings/OpenWhispr-1.webm": crypto.randomBytes(3000) };
  const file = writeBackup(dir, "bad.zip", { tamper: tampered });
  const { lines, deps } = capture();
  assert.equal(await main(["verify", file], deps), 1);
  assert.match(lines.err.join("\n"), /SHA-256 doesn't match.*BACKUP_MEMBER_CORRUPT/s);
  assert.equal(await main(["verify"], deps), 1);
  assert.match(lines.err.at(-1), /needs a backup file/);
});

test("list reads only manifests unless asked to verify", async (t) => {
  const dir = tempDir(t);
  const good = writeBackup(dir, "OpenWhispr-backup_DESKTOP-ABC_2026-12-13_020000_aaaa.zip");
  const tampered = { ...FILES, "recordings/OpenWhispr-2.webm": crypto.randomBytes(2000) };
  const damaged = writeBackup(dir, "OpenWhispr-backup_DESKTOP-ABC_2026-12-14_020000_bbbb.zip", {
    tamper: tampered,
  });
  fs.writeFileSync(path.join(dir, "OpenWhispr-backup_junk.zip"), "not a zip");
  fs.writeFileSync(path.join(dir, "unrelated.zip"), "ignored");
  fs.utimesSync(good, new Date(2026, 11, 13), new Date(2026, 11, 13));
  fs.utimesSync(damaged, new Date(2026, 11, 14), new Date(2026, 11, 14));
  fs.utimesSync(
    path.join(dir, "OpenWhispr-backup_junk.zip"),
    new Date(2026, 11, 1),
    new Date(2026, 11, 1)
  );

  const quick = capture();
  assert.equal(await main(["list", dir], quick.deps), 1);
  const names = quick.lines.out.filter((l) => /^(OK |BAD| {3}) OpenWhispr-backup/.test(l));
  assert.match(quick.lines.out[0], /^3 backups in .*\(not verified; add --verify\)/);
  assert.match(names[0], /^ {4}OpenWhispr-backup_DESKTOP-ABC_2026-12-14/);
  assert.match(names[1], /^ {4}OpenWhispr-backup_DESKTOP-ABC_2026-12-13/);
  assert.match(names[2], /^BAD OpenWhispr-backup_junk\.zip/);

  const full = capture();
  assert.equal(await main(["list", dir, "--verify"], full.deps), 1);
  const text = full.lines.out.join("\n");
  assert.match(text, /BAD OpenWhispr-backup_DESKTOP-ABC_2026-12-14_020000_bbbb\.zip/);
  assert.match(text, /OK {2}OpenWhispr-backup_DESKTOP-ABC_2026-12-13_020000_aaaa\.zip/);
});

test("list uses the folder saved in Settings, and says when there is none", async (t) => {
  const appData = tempDir(t);
  const dest = path.join(appData, "Backups");
  fs.mkdirSync(dest);
  writeBackup(dest, "OpenWhispr-backup_DESKTOP-ABC_2026-12-13_020000_aaaa.zip");
  const profile = path.join(appData, "OpenWhispr-staging");
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, ".env"), `BACKUP_DESTINATION=${dest}\n`);
  const env = { APPDATA: appData, OPENWHISPR_CHANNEL: "staging" };

  const saved = capture();
  assert.equal(await main(["list"], { ...saved.deps, env, dev: false }), 0);
  assert.match(saved.lines.out[0], /^1 backup in /);

  const none = capture();
  assert.equal(await main(["list"], { ...none.deps, env: { APPDATA: appData }, dev: false }), 4);
  assert.match(none.lines.err[0], /No backup folder/);

  const missing = capture();
  assert.equal(await main(["list", path.join(appData, "nope")], missing.deps), 4);
});

test("export runs the app's --backup client without Node mode and returns its code", async () => {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", 2, null));
    return child;
  };
  const env = { ELECTRON_RUN_AS_NODE: "1", PATH: "x" };
  const { deps } = capture();
  const launcher = { command: "C:\\Apps\\OpenWhispr\\OpenWhispr.exe", prefix: [], dev: false };
  const code = await main(["export", "--to", "D:\\Backups", "--include", "history,settings"], {
    ...deps,
    env,
    spawn,
    launcher,
  });
  assert.equal(code, 2);
  assert.equal(calls[0].command, launcher.command);
  assert.deepEqual(calls[0].args, [
    "--backup",
    "export",
    "--to",
    "D:\\Backups",
    "--include",
    "history,settings",
  ]);
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(calls[0].options.env.PATH, "x");
  assert.deepEqual(calls[0].options.stdio, ["ignore", "inherit", "inherit"]);
});

test("export reports a launch that fails", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("error", new Error("ENOENT")));
    return child;
  };
  const { lines, deps } = capture();
  const code = await main(["export"], {
    ...deps,
    env: {},
    spawn,
    launcher: { command: "x", prefix: [], dev: false },
  });
  assert.equal(code, 1);
  assert.match(lines.err.at(-1), /Couldn't start OpenWhispr: ENOENT/);
});

test("the launcher is the packaged exe in Node mode, else the repository's Electron", () => {
  const packaged = appLauncher({
    execPath: "C:\\OW\\OpenWhispr.exe",
    env: { ELECTRON_RUN_AS_NODE: "1" },
    versions: { electron: "41.0.0" },
  });
  assert.deepEqual(packaged, { command: "C:\\OW\\OpenWhispr.exe", prefix: [], dev: false });
  const dev = appLauncher({ env: {}, versions: { node: "24.0.0" } });
  assert.equal(dev.dev, true);
  assert.equal(dev.prefix[0], path.resolve(__dirname, "..", ".."));
  assert.match(dev.command, /electron(\.exe)?$/i);
  assert.equal(childEnv({ ELECTRON_RUN_AS_NODE: "1" }, true).NODE_ENV, "development");
  assert.equal(childEnv({ NODE_ENV: "production" }, true).NODE_ENV, "production");
  assert.equal(childEnv({}, false).NODE_ENV, undefined);
});

test("the profile folder follows main.js's channel rule", () => {
  assert.equal(backupUserData({ env: { APPDATA: "C:\\A" } }), path.join("C:\\A", "OpenWhispr"));
  assert.equal(
    backupUserData({ env: { APPDATA: "C:\\A" }, dev: true }),
    path.join("C:\\A", "OpenWhispr-development")
  );
  assert.equal(
    backupUserData({ env: { APPDATA: "C:\\A", OPENWHISPR_CHANNEL: "Staging" } }),
    path.join("C:\\A", "OpenWhispr-staging")
  );
});

test("help, unknown commands and the not-yet nightly schedule", async () => {
  const help = capture();
  assert.equal(await main(["--help"], help.deps), 0);
  assert.match(help.lines.out[0], /^Usage:/);
  const bare = capture();
  assert.equal(await main([], bare.deps), 1);
  const unknown = capture();
  assert.equal(await main(["import"], unknown.deps), 1);
  assert.match(unknown.lines.err[0], /Unknown command "import"/);
  const schedule = capture();
  assert.equal(await main(["schedule", "show"], schedule.deps), 1);
});
