#!/usr/bin/env node
/**
 * `npm run e2e`: one real dictation per route on this checkout's dev build, beside
 * the user's Stable app, with nothing visible but the floating pill and a tray icon.
 *
 *   npm run e2e [-- --routes azure-copilot,stub-401] [--azure-endpoint <url>]
 *               [--openrouter-model <id>]
 *
 * Routes (default all): azure-copilot, groq-openrouter, parakeet-local, stub-429,
 * stub-stall, stub-401.
 *
 * The app runs on the staging channel, whose data folder (%APPDATA%\OpenWhispr-staging)
 * is rebuilt at the start of every run and kept afterwards for diagnosis. Stable's
 * data folder is only read: the API keys a route needs (secure-keys\*.enc), its
 * Copilot login and its settings (the Azure Speech endpoint, the cleanup model).
 * A synthesized WAV is the microphone, and the dictation pill is clicked over CDP;
 * no hotkeys, no paste, no sounds, no clipboard. The clipboard, the Run keys and
 * ~/.openwhispr/cli-bridge.json are compared before and after; a clipboard change
 * fails the run only if the clipboard now holds the dictated words (the user may
 * copy something meanwhile).
 *
 * Exit 0: every route passed or was skipped; 1: a route failed or a safety check
 * changed; 2: setup failed. Report: %APPDATA%\OpenWhispr-staging\e2e-report.json.
 */

const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const core = require("./core");
const { readLocalStorageDir } = require("./leveldb");
const { listTargets, CdpSession } = require("./cdp");

const REPO = path.resolve(__dirname, "..", "..");
const APPDATA = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const PROFILE = path.join(APPDATA, "OpenWhispr-staging");
const PROFILE_MARKER = path.join(PROFILE, "e2e-profile.json");
// Kept across runs: the synthesized speech, regenerated only when the sentence changes.
const CACHE_DIR = path.join(PROFILE, "e2e-cache");
const RUN_DIR = path.join(PROFILE, "e2e-run");
const REPORT_FILE = path.join(PROFILE, "e2e-report.json");
const STABLE_DATA = path.join(APPDATA, "open-whispr");
const STABLE_INSTALL = path.join(LOCALAPPDATA, "Programs", "OpenWhispr");
const BRIDGE_FILE = path.join(os.homedir(), ".openwhispr", "cli-bridge.json");
// The staging app's own bridge file (src/helpers/cliBridgeFile.js); production's is BRIDGE_FILE.
const STAGING_BRIDGE_FILE = path.join(os.homedir(), ".openwhispr", "cli-bridge-staging.json");
const PARAKEET_DIR = path.join(os.homedir(), ".cache", "openwhispr", "parakeet-models");
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const STARTUP_APPROVED_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const DEFAULT_VITE_PORT = 5183;
const COMPILED_HELPERS = [
  "windows-key-listener.exe",
  "windows-mic-listener.exe",
  "windows-process-stats.exe",
  "windows-system-audio-helper.exe",
  "windows-text-monitor.exe",
  "windows-fast-paste.exe",
];
const PARAKEET_FILES = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"];

const VITE_READY_MS = 60000;
const APP_READY_MS = 90000;
const SETTLE_AFTER_RELOAD_MS = 4000;
const RECORDING_MARGIN_MS = 1500;
const ROW_TIMEOUT_MS = 120000;
const ENDED_WITHOUT_ROW_MS = 8000;
const IDLE_TIMEOUT_MS = 20000;
const QUIT_GRACE_MS = 10000;

const log = (message) => console.log(`[e2e] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

class SetupError extends Error {}

// Every secret the harness knows (the Azure endpoint); redacted from all output.
const secrets = [];
const safe = (text) => core.redact(text, secrets);

// ---------------------------------------------------------------- environment

// A parent shell or agent may inject variables that change git, npm or the app;
// API keys in the environment would override the copied ones.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^GIT_CONFIG_/.test(key) ||
      /_(API_KEY|TOKEN|SECRET|SECRET_ACCESS_KEY|ACCESS_KEY_ID|SESSION_TOKEN)$/i.test(key) ||
      /^CORTI_CLIENT_/i.test(key)
    ) {
      delete env[key];
    }
  }
  for (const key of [
    "GIT_EXEC_PATH",
    "GIT_TERMINAL_PROMPT",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "ELECTRON_RUN_AS_NODE",
    "NODE_ENV",
    "NODE_OPTIONS",
    "OPENWHISPR_CHANNEL",
    "OPENWHISPR_LOG_LEVEL",
    "OW_DEBUG_CDP",
    "OPENWHISPR_DEV_SERVER_PORT",
    "VITE_DEV_SERVER_PORT",
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function powershell(script, { env = cleanEnv(), timeout = 60000 } = {}) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env, encoding: "utf8", windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 }
  );
  if (result.error) throw result.error;
  return result;
}

// ------------------------------------------------------------------ processes

function processTable() {
  const result = powershell(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine," +
      "@{n='Created';e={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress"
  );
  const parsed = JSON.parse(result.stdout.trim() || "[]");
  return Array.isArray(parsed) ? parsed : [parsed];
}

// The processes under `rootPids`, parents before children. A child counts only if
// it started after its parent, so a reused PID never adopts a stranger.
function treeOf(rootPids, table) {
  const byPid = new Map(table.map((p) => [p.ProcessId, p]));
  const order = [];
  const queue = rootPids.filter((pid) => byPid.has(pid));
  const seen = new Set(queue);
  while (queue.length) {
    const pid = queue.shift();
    order.push(pid);
    const parent = byPid.get(pid);
    for (const child of table) {
      if (child.ParentProcessId !== pid || seen.has(child.ProcessId)) continue;
      if (parent && child.Created + 1000 < parent.Created) continue;
      seen.add(child.ProcessId);
      queue.push(child.ProcessId);
    }
  }
  return order;
}

const isUnder = (file, dir) =>
  Boolean(file) && file.toLowerCase().startsWith(`${dir.toLowerCase()}${path.sep}`);

function stableMains(table) {
  return table
    .filter(
      (p) =>
        p.Name === "OpenWhispr.exe" &&
        isUnder(p.ExecutablePath, STABLE_INSTALL) &&
        !/--type=/.test(p.CommandLine || "")
    )
    .map((p) => p.ProcessId);
}

// Electron processes left by an earlier harness run: their command line names the
// WAV in this profile.
function strayHarnessRoots(table) {
  const marker = path.join(CACHE_DIR, "speech.wav").toLowerCase();
  return table
    .filter((p) => (p.CommandLine || "").toLowerCase().includes(marker))
    .filter((p) => !/--type=/.test(p.CommandLine || ""))
    .map((p) => p.ProcessId);
}

function killPids(pids) {
  for (const pid of [...pids].reverse()) {
    spawnSync("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
  }
}

// Kills every process under the roots, by PID, until none is left.
async function killTrees(rootPids) {
  const roots = rootPids.filter(Boolean);
  if (!roots.length) return [];
  let table = processTable();
  const all = new Set(treeOf(roots, table));
  for (let attempt = 0; attempt < 10 && all.size; attempt += 1) {
    killPids([...all]);
    await sleep(500);
    table = processTable();
    const alive = new Set(table.map((p) => p.ProcessId));
    for (const pid of [...all]) if (!alive.has(pid)) all.delete(pid);
    for (const pid of treeOf([...all], table)) all.add(pid);
  }
  return [...all];
}

// ---------------------------------------------------------------- safety checks

function readClipboard() {
  const result = powershell(
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($null -eq $t) { '<none>' } else { $t }"
  );
  return result.status === 0 ? result.stdout : `<unreadable ${result.status}>`;
}

function regQuery(key) {
  const result = spawnSync("reg.exe", ["query", key], { encoding: "utf8", windowsHide: true });
  return result.status === 0 ? result.stdout : "<missing>";
}

const STAGING_RUN_VALUE = "com.gizmolabs.openwhispr.staging";

function hasRunValue(name) {
  return (
    spawnSync("reg.exe", ["query", RUN_KEY, "/v", name], { windowsHide: true, stdio: "ignore" })
      .status === 0
  );
}

function fileHash(file) {
  try {
    return sha256(fs.readFileSync(file));
  } catch (error) {
    return error.code === "ENOENT" ? "<missing>" : `<unreadable ${error.code}>`;
  }
}

// Hashes only; the clipboard's text is kept in memory for classifySafetyChanges
// and never printed or written.
function safetySnapshot() {
  const clipboardText = readClipboard();
  return {
    items: {
      clipboard: sha256(clipboardText),
      runKey: sha256(regQuery(RUN_KEY)),
      startupApprovedRunKey: sha256(regQuery(STARTUP_APPROVED_KEY)),
      cliBridgeFile: fileHash(BRIDGE_FILE),
    },
    clipboardText,
  };
}

// --------------------------------------------------------------- prerequisites

function electronExe() {
  const pathFile = path.join(REPO, "node_modules", "electron", "path.txt");
  if (!fs.existsSync(pathFile)) return null;
  const exe = path.join(
    REPO,
    "node_modules",
    "electron",
    "dist",
    fs.readFileSync(pathFile, "utf8").trim()
  );
  return fs.existsSync(exe) ? exe : null;
}

function checkPrerequisites(plans) {
  const problems = [];
  const exe = electronExe();
  if (!exe)
    problems.push(
      "Electron's binary is missing (run `npm ci`, then `node node_modules/electron/install.js`)"
    );
  if (!fs.existsSync(path.join(REPO, "node_modules", "vite", "bin", "vite.js"))) {
    problems.push("Vite is missing (run `npm ci`)");
  }
  if (exe) {
    const probe = spawnSync(
      exe,
      ["-e", "const D=require('better-sqlite3');new D(':memory:').close()"],
      {
        cwd: REPO,
        env: cleanEnv({ ELECTRON_RUN_AS_NODE: "1" }),
        windowsHide: true,
      }
    );
    if (probe.status !== 0) {
      problems.push(
        "better-sqlite3 is not built for Electron (run `npx electron-builder install-app-deps`)"
      );
    }
  }
  const bin = path.join(REPO, "resources", "bin");
  const missing = COMPILED_HELPERS.filter((name) => !fs.existsSync(path.join(bin, name)));
  if (plans.some((p) => p.needsParakeet)) {
    for (const name of ["sherpa-onnx-ws-win32-x64.exe", "sherpa-onnx-online-ws-win32-x64.exe"]) {
      if (!fs.existsSync(path.join(bin, name))) missing.push(name);
    }
  }
  if (missing.length) {
    problems.push(
      `resources\\bin lacks ${missing.join(", ")} (run \`npm run predev:main\` with vcvars64)`
    );
  }
  if (!fs.existsSync(path.join(REPO, "node_modules", "ffmpeg-static", "ffmpeg.exe"))) {
    problems.push("FFmpeg is missing (run `node node_modules/ffmpeg-static/install.js`)");
  }
  return problems;
}

// Model folders whose files are all there and not empty.
function downloadedParakeetModels() {
  if (!fs.existsSync(PARAKEET_DIR)) return [];
  return fs.readdirSync(PARAKEET_DIR).filter((name) =>
    PARAKEET_FILES.every((file) => {
      try {
        return fs.statSync(path.join(PARAKEET_DIR, name, file)).size > 0;
      } catch {
        return false;
      }
    })
  );
}

// What the routes take from Stable's data folder, read-only.
function readStable() {
  const envText = fs.existsSync(path.join(STABLE_DATA, ".env"))
    ? fs.readFileSync(path.join(STABLE_DATA, ".env"), "utf8")
    : "";
  const env = core.parseEnvFile(envText);
  let settings = {};
  let settingsError = null;
  try {
    settings = readLocalStorageDir(path.join(STABLE_DATA, "Local Storage", "leveldb"), "file://");
  } catch (error) {
    settingsError = error.message;
  }
  return { env, settings, settingsError };
}

// ------------------------------------------------------------------- profile

function prepareProfile({ plans, stable, dictationKey }) {
  if (fs.existsSync(PROFILE)) {
    if (!fs.existsSync(PROFILE_MARKER)) {
      throw new SetupError(
        `${PROFILE} exists but was not made by this harness; move it away if it is disposable`
      );
    }
    for (const name of fs.readdirSync(PROFILE)) {
      if (name === path.basename(CACHE_DIR)) continue;
      try {
        fs.rmSync(path.join(PROFILE, name), { recursive: true, force: true });
      } catch (error) {
        throw new SetupError(
          `could not clear ${path.join(PROFILE, name)} (${error.code}); is a staging instance still running?`
        );
      }
    }
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(
    PROFILE_MARKER,
    `${JSON.stringify({ createdBy: "scripts/e2e/run.js", at: new Date().toISOString() }, null, 2)}\n`
  );

  const needsCopilot = plans.some((p) => p.needsCopilotLogin);
  fs.writeFileSync(
    path.join(PROFILE, ".env"),
    core.envFileText({
      dictationKey,
      copilotLogin: needsCopilot ? stable.env.GITHUB_COPILOT_LOGIN : null,
    })
  );
  const keysDir = path.join(PROFILE, "secure-keys");
  fs.mkdirSync(keysDir, { recursive: true });
  for (const name of new Set(plans.flatMap((p) => p.secrets))) {
    fs.copyFileSync(
      path.join(STABLE_DATA, "secure-keys", `${name}.enc`),
      path.join(keysDir, `${name}.enc`)
    );
  }
}

// ------------------------------------------------------------------- speech

function wavDurationMs(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let byteRate = null;
  for (let pos = 12; pos + 8 <= buffer.length;) {
    const id = buffer.toString("ascii", pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    if (id === "fmt ") byteRate = buffer.readUInt32LE(pos + 16);
    if (id === "data" && byteRate) return Math.round((size / byteRate) * 1000);
    pos += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

// The fixed sentence as 48 kHz mono 16-bit speech, written to a file (never the speakers).
function ensureSpeechWav() {
  const wav = path.join(CACHE_DIR, "speech.wav");
  const metaFile = path.join(CACHE_DIR, "speech.json");
  const key = sha256(
    JSON.stringify({ text: core.SENTENCE, leadMs: 400, tailMs: 300, format: "48000/16/1" })
  );
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (meta.key === key && fs.existsSync(wav))
      return { path: wav, durationMs: meta.durationMs, cached: true };
  } catch {
    // generate below
  }
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
    "$s.SetOutputToWaveFile($env:OW_E2E_WAV, $f)",
    "$p = New-Object System.Speech.Synthesis.PromptBuilder",
    "$p.AppendBreak([TimeSpan]::FromMilliseconds(400))",
    "$p.AppendText($env:OW_E2E_TEXT)",
    "$p.AppendBreak([TimeSpan]::FromMilliseconds(300))",
    "$s.Speak($p)",
    "$s.SetOutputToNull()",
    "$s.Dispose()",
  ].join("; ");
  const result = powershell(script, {
    env: cleanEnv({ OW_E2E_WAV: wav, OW_E2E_TEXT: core.SENTENCE }),
  });
  if (result.status !== 0 || !fs.existsSync(wav)) {
    throw new SetupError(
      `System.Speech could not write the WAV: ${(result.stderr || "").trim().slice(0, 300)}`
    );
  }
  const durationMs = wavDurationMs(fs.readFileSync(wav));
  fs.writeFileSync(metaFile, `${JSON.stringify({ key, durationMs }, null, 2)}\n`);
  return { path: wav, durationMs, cached: false };
}

// ------------------------------------------------------------------- servers

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function httpStatus(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

// The `custom` speech-to-text provider's servers for stub-401, stub-429 and
// stub-stall (one port, by path: core.stubAnswer): `/v1` refuses every request
// as unauthorized; `/rate-limited/v1` rate-limits the first request of each
// pair and answers the second with the sentence; `/stall/v1` reads the first
// request of each pair whole and never answers it (main's stall watch replaces
// it), and answers the second. CORS preflights pass so a renderer fetch would
// reach any of them.
function startStubServer() {
  const stub = {
    hits: 0,
    rateLimitedHits: 0,
    stallHits: 0,
    stallArrivals: [],
    otherRequests: 0,
    server: null,
    port: null,
  };
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  stub.server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const pathname = req.url.split("?")[0];
    const transcription = req.method === "POST" && /\/audio\/transcriptions$/.test(pathname);
    if (transcription) stub.hits += 1;
    else stub.otherRequests += 1;
    const rateLimited = transcription && pathname.startsWith(`${core.STUB_RATE_LIMITED_PREFIX}/`);
    if (rateLimited) stub.rateLimitedHits += 1;
    const stall = transcription && pathname.startsWith(`${core.STUB_STALL_PREFIX}/`);
    if (stall) {
      stub.stallHits += 1;
      stub.stallArrivals.push({
        at: Date.now(),
        bytes: Number(req.headers["content-length"]) || null,
      });
    }
    const answer = core.stubAnswer({
      path: pathname,
      rateLimitedHit: stub.rateLimitedHits,
      stallHit: stub.stallHits,
    });
    req.resume();
    req.on("end", () => {
      // Read whole and never answered: the client gives up on it.
      if (answer.silent) return;
      res.writeHead(answer.status, { ...cors, ...answer.headers });
      res.end(answer.body);
    });
  });
  return new Promise((resolve, reject) => {
    stub.server.once("error", reject);
    stub.server.listen(0, "127.0.0.1", () => {
      stub.port = stub.server.address().port;
      resolve(stub);
    });
  });
}

// ------------------------------------------------------------------ the app

const children = [];
// Every process seen under the ones this run started (PID → creation time), so a
// helper whose parent already exited is still found and stopped.
const ownProcesses = new Map();

function recordOwnTree(table) {
  const created = new Map(table.map((p) => [p.ProcessId, p.Created]));
  for (const pid of treeOf(
    children.map((c) => c.pid),
    table
  )) {
    ownProcesses.set(pid, created.get(pid));
  }
}

// The process's output goes to <RUN_DIR>\<name>.log a whole line at a time, with
// every known secret redacted (the app logs its Azure endpoint).
function spawnLogged(name, command, args, { cwd, env }) {
  const logFile = path.join(RUN_DIR, `${name}.log`);
  const child = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    // Its own process group: a Ctrl+C here reaches only this script, which then
    // kills the whole tree by PID.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entry = { name, pid: child.pid, child, logFile, exited: null };
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      pending += chunk;
      const end = pending.lastIndexOf("\n");
      if (end === -1) return;
      fs.appendFileSync(logFile, safe(pending.slice(0, end + 1)));
      pending = pending.slice(end + 1);
    });
    stream.on("end", () => {
      if (pending) fs.appendFileSync(logFile, safe(pending));
      pending = "";
    });
  }
  child.on("exit", (code) => {
    entry.exited = code ?? -1;
  });
  children.push(entry);
  return entry;
}

function tail(file, lines = 25) {
  try {
    return safe(fs.readFileSync(file, "utf8").split(/\r?\n/).slice(-lines).join("\n"));
  } catch {
    return "";
  }
}

async function pickVitePort() {
  if (await isPortFree(DEFAULT_VITE_PORT)) return DEFAULT_VITE_PORT;
  const port = await freePort();
  log(`port ${DEFAULT_VITE_PORT} is in use (left alone); the renderer runs on ${port}`);
  return port;
}

async function startVite(port) {
  const vite = spawnLogged(
    "vite",
    process.execPath,
    [path.join(REPO, "node_modules", "vite", "bin", "vite.js")],
    {
      cwd: path.join(REPO, "src"),
      env: cleanEnv({ OPENWHISPR_DEV_SERVER_PORT: String(port) }),
    }
  );
  const deadline = Date.now() + VITE_READY_MS;
  while (Date.now() < deadline) {
    if (vite.exited !== null)
      throw new SetupError(`Vite exited (${vite.exited}):\n${tail(vite.logFile)}`);
    if ((await httpStatus(`http://127.0.0.1:${port}/`)) === 200) return { port, entry: vite };
    await sleep(300);
  }
  throw new SetupError(
    `Vite did not answer on ${port} within ${VITE_READY_MS / 1000}s:\n${tail(vite.logFile)}`
  );
}

// Writes the base settings into the profile before the app first starts (see
// seedStorage.js), then reads them back from the LevelDB files.
function seedSettings({ vitePort, settings }) {
  const origin = `http://localhost:${vitePort}`;
  const result = spawnSync(electronExe(), [path.join(__dirname, "seedStorage.js")], {
    cwd: REPO,
    env: cleanEnv({
      OW_E2E_USER_DATA: PROFILE,
      OW_E2E_ORIGIN: origin,
      OW_E2E_SETTINGS: JSON.stringify(settings),
    }),
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  if (result.error || result.status !== 0) {
    const output = `${result.stdout || ""}${result.stderr || ""}`.trim().slice(-500);
    throw new SetupError(
      `could not seed the profile's settings (${result.error?.message || result.status}): ${output}`
    );
  }
  const stored = readLocalStorageDir(path.join(PROFILE, "Local Storage", "leveldb"), origin);
  const missing = Object.keys(settings).filter((key) => stored[key] !== settings[key]);
  if (missing.length) throw new SetupError(`the seeded profile lacks ${missing.join(", ")}`);
}

function startApp({ vitePort, cdpPort, wavPath }) {
  return spawnLogged(
    "electron",
    process.execPath,
    [
      path.join(REPO, "scripts", "run-electron.js"),
      "--dev",
      "--log-level=debug",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wavPath}%noloop`,
    ],
    {
      cwd: REPO,
      env: cleanEnv({
        NODE_ENV: "development",
        OPENWHISPR_CHANNEL: "staging",
        // Esc stays with the user's apps while a route records.
        OPENWHISPR_NO_GLOBAL_CANCEL_HOTKEY: "1",
        // The local stub gets a hosted endpoint's deadline and stall watch.
        OPENWHISPR_TEST_HOSTED_STT_DEADLINE: "1",
        OW_DEBUG_CDP: String(cdpPort),
        OPENWHISPR_DEV_SERVER_PORT: String(vitePort),
      }),
    }
  );
}

// ------------------------------------------------------------------- CDP

class AppDriver {
  constructor({ cdpPort, vitePort, appEntry }) {
    this.cdpPort = cdpPort;
    this.origins = [`http://localhost:${vitePort}`, `http://127.0.0.1:${vitePort}`];
    this.appEntry = appEntry;
    this.sessions = new Map();
  }

  isAppPage(target) {
    if (target.type !== "page") return false;
    try {
      return this.origins.includes(new URL(target.url).origin);
    } catch {
      return false;
    }
  }

  isDictationPage(target) {
    if (!this.isAppPage(target)) return false;
    const params = new URL(target.url).searchParams;
    return [...params.keys()].length === 0;
  }

  async targets() {
    return (await listTargets(this.cdpPort)).filter((t) => this.isAppPage(t));
  }

  async session(target) {
    const cached = this.sessions.get(target.id);
    if (cached && !cached.closed) return cached;
    const session = await CdpSession.connect(target.webSocketDebuggerUrl);
    this.sessions.set(target.id, session);
    return session;
  }

  async dictation() {
    const target = (await this.targets()).find((t) => this.isDictationPage(t));
    if (!target) throw new Error("the dictation window is gone");
    return this.session(target);
  }

  async eval(expression, options) {
    return (await this.dictation()).evaluate(expression, options);
  }

  // Waits for the dictation window with its pill and the preload bridge.
  async waitReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      if (this.appEntry.exited !== null) {
        throw new SetupError(
          `the app exited (${this.appEntry.exited}); a staging instance may already hold the lock:\n${tail(this.appEntry.logFile)}`
        );
      }
      try {
        const ready = await this.eval(
          "document.readyState === 'complete' && !!window.electronAPI && !!document.querySelector('.voice-pill-control')",
          { timeoutMs: 3000 }
        );
        if (ready) return;
      } catch (error) {
        lastError = error;
      }
      await sleep(400);
    }
    throw new SetupError(
      `the dictation window did not get ready: ${lastError?.message || "timeout"}`
    );
  }

  // Writes settings in the dictation window's localStorage (shared by every window
  // of the origin), reloads every app window so their stores read them, and returns
  // the keys whose value didn't survive the reload (names only). A window still
  // loading is left to finish first, so its load isn't aborted.
  async applySettings(settings) {
    await this.eval(
      `(() => { const s = ${JSON.stringify(settings)}; for (const k of Object.keys(s)) localStorage.setItem(k, s[k]); return true; })()`
    );
    for (const target of await this.targets()) {
      const session = await this.session(target);
      await waitFor(
        () =>
          session
            .evaluate("document.readyState === 'complete'", { timeoutMs: 3000 })
            .catch(() => false),
        { timeoutMs: 30000, intervalMs: 250 }
      );
      await session.send("Page.reload", {}).catch(() => {});
    }
    await sleep(500);
    await this.waitReady(APP_READY_MS);
    await sleep(SETTLE_AFTER_RELOAD_MS);
    return this.eval(
      `(() => { const s = ${JSON.stringify(settings)}; return Object.keys(s).filter((k) => localStorage.getItem(k) !== s[k]); })()`
    );
  }

  pillState() {
    return this.eval(
      "(() => document.querySelector('.voice-pill-control')?.dataset.pillState ?? null)()"
    );
  }

  click() {
    return this.eval(
      "(() => { const pill = document.querySelector('.voice-pill-control'); if (!pill) throw new Error('no .voice-pill-control'); pill.click(); return true; })()"
    );
  }

  async lastHistoryId() {
    const page = await this.eval("window.electronAPI.listHistory({ limit: 1 })");
    return page?.rows?.[0]?.id ?? 0;
  }

  async findNewRow(afterId) {
    const page = await this.eval("window.electronAPI.listHistory({ limit: 5 })", {
      timeoutMs: 5000,
    });
    return (page?.rows || []).find(
      (row) => row.id > afterId && (row.status === "completed" || row.status === "failed")
    );
  }

  getItem(id) {
    return this.eval(`window.electronAPI.getHistoryItem(${Number(id)})`);
  }

  errorCardText() {
    return this.eval(
      "(() => { const card = document.querySelector('section[role=\"alert\"]'); return card ? card.innerText.trim() : null; })()"
    );
  }

  closeAll() {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }

  // Asks the browser to close (Electron then quits the app); the tree is killed
  // by PID afterwards either way.
  async requestQuit() {
    try {
      const version = await (await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`)).json();
      const browser = await CdpSession.connect(version.webSocketDebuggerUrl, { timeoutMs: 3000 });
      await browser.send("Browser.close", {}, { timeoutMs: 3000 }).catch(() => {});
      browser.close();
    } catch {
      // already gone
    }
  }
}

// ------------------------------------------------------------------- logs

function currentLogFile() {
  const dir = path.join(PROFILE, "logs");
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((name) => /^debug-.*\.log$/.test(name) && !/-text\.log$/.test(name))
    .map((name) => path.join(dir, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] || null;
}

function logPosition() {
  const file = currentLogFile();
  return { file, offset: file ? fs.statSync(file).size : 0 };
}

function readLogSince(position) {
  const file = currentLogFile();
  if (!file) return "";
  const read = (name, offset) => {
    const buffer = fs.readFileSync(name);
    return buffer.subarray(Math.min(offset, buffer.length)).toString("utf8");
  };
  if (position.file && position.file !== file)
    return read(position.file, position.offset) + read(file, 0);
  return read(file, position.file === file ? position.offset : 0);
}

// ------------------------------------------------------------------- routes

async function waitFor(check, { timeoutMs, intervalMs = 150 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

async function runRoute(driver, plan, { base, wav, stub }) {
  const started = Date.now();
  const outcome = {
    route: plan.id,
    title: plan.title,
    status: "fail",
    reason: "",
    sttMs: null,
    cleanupMs: null,
    totalMs: null,
    expected: { stt: plan.stt, cleanup: plan.cleanup, failure: plan.expectFailure },
  };
  const notStuck = await driver.applySettings({ ...base, ...plan.settings });
  if (notStuck.length) {
    outcome.reason = `settings did not stick: ${notStuck.join(", ")}`;
    return outcome;
  }

  const baselineId = await driver.lastHistoryId();
  const hitsBefore = stub?.hits ?? 0;
  const stallArrivalsBefore = stub?.stallArrivals.length ?? 0;
  const logStart = logPosition();

  await driver.click();
  const recording = await waitFor(async () => (await driver.pillState()) === "recording", {
    timeoutMs: 8000,
  });
  if (!recording) {
    outcome.reason = `recording did not start (pill state ${await driver.pillState()})`;
    return outcome;
  }
  await sleep(wav.durationMs + RECORDING_MARGIN_MS);
  await driver.click();
  const stoppedAt = Date.now();

  // A row, or the pill back at rest for a while without one (a cancel, or
  // nothing heard), ends the wait.
  let idleSince = null;
  let endedWithoutRow = false;
  const row = await waitFor(
    async () => {
      const found = await driver.findNewRow(baselineId);
      if (found) return found;
      const state = await driver.pillState();
      if (core.isPillBusy(state)) idleSince = null;
      else idleSince ??= Date.now();
      endedWithoutRow = idleSince !== null && Date.now() - idleSince > ENDED_WITHOUT_ROW_MS;
      return endedWithoutRow ? { none: true } : null;
    },
    { timeoutMs: ROW_TIMEOUT_MS, intervalMs: 100 }
  ).then((found) => (found?.none ? null : found));
  const totalMs = row ? Date.now() - stoppedAt : null;
  const detail = row ? await driver.getItem(row.id) : null;
  const errorCardText = plan.expectFailure
    ? await waitFor(() => driver.errorCardText(), { timeoutMs: 8000 })
    : null;
  await waitFor(async () => !core.isPillProcessing(await driver.pillState()), {
    timeoutMs: IDLE_TIMEOUT_MS,
  });

  const routeLog = readLogSince(logStart);
  const scanned = core.scanLog(routeLog, { routeId: plan.id });
  const logProblems = scanned.problems;
  // The app's own numbers for the stalled send; the stub's arrivals beside them.
  let stall;
  if (plan.expectStallReplacement) {
    const arrivals = (stub?.stallArrivals || []).slice(stallArrivalsBefore);
    stall = {
      ...core.stallFromLog(routeLog),
      arrivalGapMs: arrivals.length >= 2 ? arrivals[1].at - arrivals[0].at : null,
      firstSendBytes: arrivals[0]?.bytes ?? null,
    };
  }
  const verdict = core.evaluateDictation(plan, {
    item: detail?.success ? detail.item : null,
    steps: detail?.steps || [],
    totalMs,
    timedOut: !row && !endedWithoutRow,
    endedWithoutRow,
    logProblems,
    logNotes: scanned.notes,
    errorCardText,
    stubHits: (stub?.hits ?? 0) - hitsBefore,
    stall,
  });
  const steps = detail?.steps || [];
  return {
    ...outcome,
    status: verdict.pass ? "pass" : "fail",
    reason: safe(verdict.reason),
    sttMs: verdict.sttMs,
    cleanupMs: verdict.cleanupMs,
    totalMs: verdict.totalMs,
    recall: verdict.recall,
    rowId: row?.id ?? null,
    rowStatus: detail?.item?.status ?? null,
    errorCode: detail?.item?.errorCode ?? null,
    hasAudio: detail?.item?.hasAudio ?? null,
    rawText: detail?.item?.rawText ?? null,
    finalText: detail?.item?.text ?? null,
    steps: steps.map((s) => ({
      kind: s.kind,
      outcome: s.outcome,
      provider: s.provider,
      model: s.model,
      ms: s.ms,
      errorCode: s.errorCode ?? s.detail?.failure?.code ?? null,
    })),
    errorCard: errorCardText ? safe(errorCardText).slice(0, 300) : null,
    stubHits: plan.needsStub ? (stub?.hits ?? 0) - hitsBefore : undefined,
    stall,
    logProblems: logProblems.map((entry) => safe(entry.text).slice(0, 500)),
    wallMs: Date.now() - started,
  };
}

// --------------------------------------------------------------------- main

function gitDescribe() {
  const run = (args) =>
    spawnSync("git", args, { cwd: REPO, env: cleanEnv(), encoding: "utf8", windowsHide: true });
  const head = run(["rev-parse", "HEAD"]);
  const status = run(["status", "--porcelain"]);
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
  };
}

function usage() {
  return [
    "usage: npm run e2e [-- --routes <a,b>] [--azure-endpoint <url>] [--openrouter-model <id>]",
    `routes: ${core.ROUTE_IDS.join(", ")} (default: all)`,
  ].join("\n");
}

async function main() {
  const startedAt = new Date();
  if (process.platform !== "win32") {
    console.error(
      "[e2e] this harness runs on Windows only (it drives the Windows build next to Stable)"
    );
    return 2;
  }
  let options;
  try {
    options = core.parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return 0;
    }
    options.routeIds = core.selectRoutes(options.routes);
  } catch (error) {
    console.error(`[e2e] ${error.message}\n${usage()}`);
    return 2;
  }
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor < 24) {
    console.error(
      `[e2e] Node ${process.versions.node}: this repo needs Node 24 (package.json engines). ` +
        "Run it with Node 24's node.exe first on PATH."
    );
    return 2;
  }

  const report = {
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    durationMs: null,
    checkout: { path: REPO, ...gitDescribe() },
    node: process.versions.node,
    profile: PROFILE,
    routes: [],
    skipped: [],
    safety: null,
    stable: null,
    setupError: null,
    exitCode: null,
  };
  const results = [];
  let driver = null;
  let stub = null;
  let before = null;
  let stagingRunValueBefore = false;
  let stableBefore = [];
  const stableSamples = [];
  let interrupted = false;

  const shutdown = async () => {
    if (driver) {
      await driver.requestQuit();
      driver.closeAll();
    }
    const app = children.find((c) => c.name === "electron");
    if (app && app.exited === null) {
      await waitFor(async () => app.exited !== null, { timeoutMs: QUIT_GRACE_MS, intervalMs: 250 });
    }
    const roots = children.map((c) => c.pid);
    const table = processTable();
    roots.push(
      ...table.filter((p) => ownProcesses.get(p.ProcessId) === p.Created).map((p) => p.ProcessId)
    );
    // Electron may have outlived its launcher; find it by the profile's WAV path.
    roots.push(...strayHarnessRoots(table));
    const survivors = await killTrees([...new Set(roots)]);
    if (survivors.length) log(`warning: could not stop PIDs ${survivors.join(", ")}`);
    report.leftoverProcesses = survivors;
    if (stub?.server) {
      // A silent request's connection may still be open.
      stub.server.closeAllConnections?.();
      await new Promise((resolve) => stub.server.close(resolve));
    }
  };

  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    log("interrupted; stopping everything this run started");
    shutdown().finally(() => process.exit(2));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // Setup: everything that can fail before a dictation runs.
    const stable = readStable();
    const azureEndpoint = options.azureEndpoint || stable.settings.azureSpeechEndpoint || null;
    if (azureEndpoint) secrets.push(azureEndpoint);
    const parakeetModels = downloadedParakeetModels();
    const parakeetModel = core.pickParakeetModel({
      downloaded: parakeetModels,
      stableChoice: stable.settings.parakeetModel,
    });

    const routeIds = options.routeIds.filter((id) => {
      if (id === "parakeet-local" && !parakeetModel) {
        report.skipped.push({
          route: id,
          reason: `no Parakeet model downloaded in ${PARAKEET_DIR}`,
        });
        results.push({
          route: id,
          status: "skip",
          reason: "no Parakeet model downloaded",
          sttMs: null,
          cleanupMs: null,
          totalMs: null,
        });
        return false;
      }
      return true;
    });

    const context = {
      azureEndpoint,
      stableSettings: stable.settings,
      parakeetModel,
      openrouterModel: options.openrouterModel,
    };
    let plans = routeIds.map((id) => core.routePlan(id, context));

    const problems = checkPrerequisites(plans);
    for (const plan of plans) {
      for (const name of plan.secrets) {
        if (!fs.existsSync(path.join(STABLE_DATA, "secure-keys", `${name}.enc`))) {
          problems.push(`${plan.id} needs ${name}, which Stable's profile doesn't have`);
        }
      }
      if (plan.needsCopilotLogin && !stable.env.GITHUB_COPILOT_LOGIN) {
        problems.push(
          `${plan.id} needs Stable's GITHUB_COPILOT_LOGIN (sign in to Copilot in Stable)`
        );
      }
      if (plan.needsAzureEndpoint) {
        if (!azureEndpoint) {
          problems.push(
            `${plan.id} needs the Azure Speech endpoint: Stable's settings ${stable.settingsError ? `could not be read (${stable.settingsError})` : "have none"}; pass --azure-endpoint`
          );
        } else if (!/^https:\/\//i.test(azureEndpoint)) {
          problems.push(`${plan.id}: the Azure Speech endpoint is not an https URL`);
        }
      }
    }
    if (problems.length) throw new SetupError(problems.map((p) => `  - ${p}`).join("\n"));

    const dictationKey = core.pickDictationKey(stable.env.DICTATION_KEY);
    let table = processTable();
    const strays = strayHarnessRoots(table);
    if (strays.length) {
      log(`stopping a previous run's app (PIDs ${strays.join(", ")})`);
      await killTrees(strays);
    }
    stableBefore = stableMains(table);
    stableSamples.push({ at: "start", pids: stableBefore });
    log(
      stableBefore.length
        ? `Stable is running (PID ${stableBefore.join(", ")}); it is left alone`
        : "Stable is not running"
    );

    prepareProfile({ plans, stable, dictationKey });
    const wav = ensureSpeechWav();
    log(`speech: ${(wav.durationMs / 1000).toFixed(1)}s WAV${wav.cached ? " (cached)" : ""}`);
    if (plans.some((p) => p.needsStub)) {
      stub = await startStubServer();
      Object.assign(context, core.stubBaseUrls(stub.port));
      plans = plans.map((p) => (p.needsStub ? core.routePlan(p.id, context) : p));
    }

    before = safetySnapshot();
    stagingRunValueBefore = hasRunValue(STAGING_RUN_VALUE);
    const base = core.baseSettings({ dictationKey });
    const vitePort = await pickVitePort();
    seedSettings({ vitePort, settings: base });
    const vite = await startVite(vitePort);
    const cdpPort = await freePort();
    log(`renderer on ${vite.port}, app on CDP ${cdpPort}, profile ${PROFILE}`);
    const appStartedAt = Date.now();
    const app = startApp({ vitePort: vite.port, cdpPort, wavPath: wav.path });
    driver = new AppDriver({ cdpPort, vitePort: vite.port, appEntry: app });
    await driver.waitReady(APP_READY_MS);
    recordOwnTree(processTable());
    report.cliBridge = {
      ownFileWhileRunning:
        fs.existsSync(STAGING_BRIDGE_FILE) &&
        fs.statSync(STAGING_BRIDGE_FILE).mtimeMs >= appStartedAt - 1000,
    };
    const startupLog = readLogSince({ file: null, offset: 0 });
    report.startupLogProblems = core
      .scanLog(startupLog, { routeId: null })
      .problems.map((entry) => safe(entry.text).slice(0, 300));

    for (const plan of plans) {
      log(`route ${plan.id}: ${plan.title}`);
      let result;
      try {
        result = await runRoute(driver, plan, { base, wav, stub });
      } catch (error) {
        if (error instanceof SetupError) throw error;
        result = {
          route: plan.id,
          status: "fail",
          reason: safe(`harness error: ${error.message}`),
          sttMs: null,
          cleanupMs: null,
          totalMs: null,
        };
      }
      results.push(result);
      table = processTable();
      recordOwnTree(table);
      stableSamples.push({ at: `after ${plan.id}`, pids: stableMains(table) });
      log(`route ${plan.id}: ${result.status} (${result.reason})`);
    }
  } catch (error) {
    report.setupError = safe(
      error instanceof SetupError ? error.message : error.stack || error.message
    );
    console.error(`[e2e] setup failed:\n${report.setupError}`);
  } finally {
    if (!interrupted) await shutdown();
  }
  if (interrupted) return 2;
  if (report.cliBridge) report.cliBridge.ownFileAfterQuit = fs.existsSync(STAGING_BRIDGE_FILE);

  if (before) {
    const after = safetySnapshot();
    const changed = core.changedSnapshotItems(before.items, after.items);
    const { failing, others } = core.classifySafetyChanges(changed, {
      clipboardAfter: after.clipboardText,
    });
    report.safety = {
      checked: Object.keys(before.items),
      changed: failing,
      changedByOthers: others,
      repaired: [],
    };
    // The app's own channel value is the one Run entry this run can have added;
    // it would start Stable a second time at login.
    if (!stagingRunValueBefore && hasRunValue(STAGING_RUN_VALUE)) {
      spawnSync("reg.exe", ["delete", RUN_KEY, "/v", STAGING_RUN_VALUE, "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
      report.safety.repaired.push(`removed the Run value ${STAGING_RUN_VALUE} the test app added`);
    }
  }
  const stableAfter = stableMains(processTable());
  stableSamples.push({ at: "end", pids: stableAfter });
  report.stable = {
    samples: stableSamples,
    keptRunning:
      stableBefore.length > 0 &&
      stableSamples.every((s) => stableBefore.every((pid) => s.pids.includes(pid))),
  };

  const order = new Map(core.ROUTE_IDS.map((id, index) => [id, index]));
  results.sort((a, b) => order.get(a.route) - order.get(b.route));
  report.routes = results;
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedAt.getTime();
  report.exitCode = core.exitCodeFor({
    setupFailed: Boolean(report.setupError),
    results,
    safetyChanged: Boolean(report.safety?.changed.length),
  });
  try {
    fs.mkdirSync(PROFILE, { recursive: true });
    fs.writeFileSync(REPORT_FILE, `${safe(JSON.stringify(report, null, 2))}\n`);
  } catch (error) {
    log(`could not write the report: ${error.message}`);
  }

  if (results.length) console.log(`\n${core.formatTable(results)}\n`);
  if (report.safety) {
    log(
      report.safety.changed.length
        ? `SAFETY: changed during the run: ${report.safety.changed.join(", ")}`
        : `safety: unchanged (${report.safety.checked.filter((item) => !report.safety.changedByOthers.includes(item)).join(", ")})`
    );
    if (report.safety.changedByOthers.length) {
      log(
        `safety: ${report.safety.changedByOthers.join(", ")} changed, but not to anything the test dictated (copied by someone else?)`
      );
    }
    if (report.safety.repaired.length) log(`safety: ${report.safety.repaired.join("; ")}`);
  }
  if (stableBefore.length) {
    log(
      report.stable.keptRunning
        ? "Stable kept running throughout"
        : "Stable did NOT keep running throughout"
    );
  }
  if (report.cliBridge) {
    log(
      `CLI bridge: the test app ${report.cliBridge.ownFileWhileRunning ? "wrote" : "did not write"} ` +
        `${path.basename(STAGING_BRIDGE_FILE)}${report.cliBridge.ownFileAfterQuit ? ", still there after quit" : " and removed it on quit"}`
    );
  }
  log(
    `${((Date.now() - startedAt.getTime()) / 1000).toFixed(0)}s; report ${REPORT_FILE}; logs ${path.join(PROFILE, "logs")} and ${RUN_DIR}`
  );
  return report.exitCode;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`[e2e] ${safe(error.stack || error.message)}`);
    process.exit(2);
  }
);
