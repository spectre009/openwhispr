const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const {
  cmdRestore,
  parseRestoreArgs,
  createRenderer,
  endpointHosts,
  bar,
} = require("../../src/cli/restoreCommand");
const { ZipWriter } = require("../../src/helpers/backup/zip64");
const { buildManifest } = require("../../src/helpers/backup/manifest");
const { sealKeys } = require("../../src/helpers/backup/keysBundle");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-restore-cli-"));
  t.after(() =>
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  return dir;
}

async function makeArchive(dir, { keys = false } = {}) {
  const files = {
    "README.txt": Buffer.from("readme"),
    "settings/settings.json": Buffer.from(
      JSON.stringify({
        schema: "openwhispr-settings/v1",
        localStorage: { cloudBaseUrl: "https://my.example.com/v1" },
        env: { AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com" },
      })
    ),
  };
  if (keys) files["keys/keys.enc"] = await sealKeys({ OPENAI_API_KEY: "sk" }, "the passphrase");
  const manifest = buildManifest({
    jobId: "job_0123456789",
    createdAt: "2026-12-15T10:00:00.000Z",
    trigger: "manual",
    app: { version: "1.11.1", commit: null, channel: "selfhost-stable" },
    source: { computer: "cerberus-x", os: "Windows 11" },
    categories: { history: false, recordings: false, settings: true, logs: false, keys },
    keys: keys ? { count: 1 } : null,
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

/** A fake OpenWhispr: records what it was started with and writes the receipt. */
function fakeSpawn(receipt, seen) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.pid = process.pid;
    const stdinChunks = [];
    child.stdin = { end: (text) => stdinChunks.push(text) };
    seen.push({ command, args, options, stdin: stdinChunks });
    const out = args[args.indexOf("--out") + 1];
    setTimeout(() => {
      fs.writeFileSync(
        path.join(out, "progress.json"),
        JSON.stringify({ pid: process.pid, phases: [{ id: "check", state: "done", files: 3 }] })
      );
      fs.writeFileSync(path.join(out, "receipt.json"), JSON.stringify(receipt));
    }, 20);
    return child;
  };
}

function deps(overrides = {}) {
  const lines = [];
  return {
    lines,
    out: (l) => lines.push(l),
    err: (l) => lines.push(`ERR ${l}`),
    write: (t) => lines.push(t),
    env: {},
    tty: false,
    launcher: { command: "OpenWhispr.exe", prefix: [], dev: false },
    childEnv: (env) => ({ ...env }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))),
    promptLine: () => null,
    readStdin: () => "",
    ...overrides,
  };
}

test("arguments", () => {
  assert.deepEqual(parseRestoreArgs(["a.zip", "--include", "history,keys", "--yes"]), {
    include: ["history", "keys"],
    dryRun: false,
    yes: true,
    passphraseStdin: false,
    start: true,
    zip: "a.zip",
  });
  assert.match(parseRestoreArgs([]).error, /needs a backup file/);
  assert.match(parseRestoreArgs(["a.zip", "--bogus"]).error, /unknown option/);
  assert.equal(parseRestoreArgs(["--undo"]).undo, true);
});

test("progress: a console line per phase, rewritten in place; plain output every 5 s", () => {
  const ttyOut = [];
  const r = createRenderer({
    write: (t) => ttyOut.push(t),
    tty: true,
    kind: "restore",
    now: () => 0,
  });
  r.draw({ phases: [{ id: "check", state: "running", done: 50, total: 100, unit: "bytes" }] });
  r.draw({ phases: [{ id: "check", state: "done", files: 2, bytes: 100 }] });
  r.end();
  const text = ttyOut.join("");
  assert.match(text, /▸ Check and unpack +\[█{10}░{10}\] {2}50%/);
  assert.match(text, /\r\x1b\[2K {2}✓ Check and unpack +2 files · 100 B\n/);
  const plain = [];
  let t = 0;
  const p = createRenderer({
    write: (x) => plain.push(x),
    tty: false,
    kind: "restore",
    now: () => t,
  });
  const running = { phases: [{ id: "check", state: "running", done: 1, total: 4, unit: "items" }] };
  p.draw(running);
  p.draw(running);
  t = 6000;
  p.draw(running);
  assert.equal(plain.length, 2);
  assert.equal(bar(1, 4), "[████] 100%");
});

test("the preview names the endpoints restored settings send keys to", () => {
  assert.deepEqual(
    endpointHosts({
      localStorage: { a: "https://my.example.com/v1", b: "nope", c: "https://api.openwhispr.com" },
      env: { E: "http://localhost:8080/x" },
    }),
    ["localhost:8080", "my.example.com"]
  );
});

test("restore hands the confirmed archive, its digest and the passphrase to OpenWhispr", async (t) => {
  const dir = tempDir(t);
  const { file, digest } = await makeArchive(dir, { keys: true });
  const seen = [];
  const d = deps({
    spawn: fakeSpawn(
      { code: 0, outcome: "restored", counts: { settings: true, keys: 1 }, log: "L" },
      seen
    ),
    readStdin: () => "the passphrase\r\n",
  });
  const code = await cmdRestore([file, "--yes", "--passphrase-stdin"], d);
  assert.equal(code, 0, d.lines.join("\n"));
  const { args, options, stdin } = seen[0];
  assert.deepEqual(args.slice(0, 7), [
    "--restore-session",
    "--job",
    args[2],
    "--manifest-sha256",
    digest,
    "--include",
    "settings,keys",
  ]);
  assert.ok(args.includes("--keys"));
  assert.equal(args.at(-3), path.resolve(file));
  assert.deepEqual(stdin, ["the passphrase"]);
  assert.equal(options.detached, true);
  assert.ok(!args.join(" ").includes("passphrase"), "never on the command line");
  assert.ok(
    d.lines.some((l) =>
      /Endpoints the restored settings use: my\.example\.com, res\.openai\.azure\.com/.test(l)
    )
  );
  assert.ok(d.lines.some((l) => /^Restored: settings, 1 API keys & sign-ins\.$/.test(l)));
});

test("a wrong passphrase, or no --yes off a console, starts nothing", async (t) => {
  const dir = tempDir(t);
  const { file } = await makeArchive(dir, { keys: true });
  const seen = [];
  const wrong = deps({ spawn: fakeSpawn({ code: 0 }, seen), readStdin: () => "nope nope nope" });
  assert.equal(await cmdRestore([file, "--yes", "--passphrase-stdin"], wrong), 7);
  const noYes = deps({ spawn: fakeSpawn({ code: 0 }, seen) });
  assert.equal(await cmdRestore([file, "--include", "settings"], noYes), 1);
  assert.match(noYes.lines.join("\n"), /needs --yes/);
  // On a console: three wrong tries, then nothing.
  const tries = [];
  const prompts = deps({
    tty: true,
    spawn: fakeSpawn({ code: 0 }, seen),
    promptLine: (p) => (tries.push(p), "wrong wrong"),
  });
  assert.equal(await cmdRestore([file], prompts), 7);
  assert.equal(tries.length, 3);
  assert.equal(seen.length, 0);
});

test("a session that dies without a receipt is reported, not waited on forever", async (t) => {
  const dir = tempDir(t);
  const { file } = await makeArchive(dir);
  const d = deps({
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 999999;
      setTimeout(() => child.emit("exit", 1), 5);
      return child;
    },
  });
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  t.after(() => (Date.now = realNow));
  d.sleep = async () => {
    skew += 3000;
    await new Promise((r) => setTimeout(r, 1));
  };
  const code = await cmdRestore([file, "--yes", "--include", "settings"], d);
  assert.equal(code, 1);
  assert.match(d.lines.join("\n"), /stopped without finishing \(exit code 1\)/);
});
