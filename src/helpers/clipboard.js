const { clipboard, systemPreferences } = require("electron");
const { spawn, spawnSync } = require("child_process");
const { randomUUID } = require("crypto");
const { killProcess } = require("../utils/process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const debugLogger = require("./debugLogger");
const { logText } = require("../utils/logText.js");
const { getLinuxSessionInfo } = require("./linuxSession");
const { getCosmicActiveAppId } = require("./cosmicToplevel");
const {
  PASTE_NOT_SENT,
  PASTE_TARGET_UNAVAILABLE,
  correlationLogFields,
  newPasteAttemptId,
} = require("./pasteRecovery");

const CACHE_TTL_MS = 30000;

// isTrustedAccessibilityClient() is a cheap synchronous syscall, so the cache
// only exists to debounce the dialog shown on denial.
const ACCESSIBILITY_CHECK_TTL_MS = 5000;

const PASTE_DELAYS = {
  darwin: 120,
  win32_fast: 10,
  win32_nircmd: 30,
  win32_pwsh: 40,
  linux: 50,
};

// How long a Linux paste or copy waits for the user to let go of held modifiers
// before giving up and leaving the text on the clipboard. Covers someone still
// resting on the rest of a push-to-talk chord; a key held on purpose past this
// surfaces as an unpasted transcript instead of an indefinite wait.
const MODIFIER_RELEASE_WAIT_MS = 1500;

// How long the macOS fast-paste binary keeps the transcript as a pasteboard
// promise, waiting for the target to read it (`--await-read` in
// resources/macos-fast-paste.swift), on top of the time its own work may take.
const PASTE_READ_BUDGET_MS = 3000;
const FAST_PASTE_TIMEOUT_MS = 3000;

// Tags the fast-paste binary's transcript item; keep in sync with
// pasteSessionType in resources/macos-fast-paste.swift.
const PASTE_SESSION_TYPE = "com.openwhispr.paste-session";
const PASTE_POSTED = /^PASTE_POSTED( typed)?$/m;
const PASTE_READ_VERDICT = /^PASTE_(?:READ \d+|NOT_READ|REPLACED|TYPED)$/m;

// windows-fast-paste's `FOCUS` line: whether the window captured at recording
// start came back to the front, and which window (and app) had the foreground
// when Ctrl+V went out. An older binary prints none.
const FAST_PASTE_FOCUS = /^FOCUS restore=(\S+) foreground=(\S+) pid=(\d+) target=(\S+) exe=(.*)$/m;

function parseFastPasteFocus(output) {
  const match = FAST_PASTE_FOCUS.exec(output || "");
  if (!match) return {};
  return {
    focusRestore: match[1],
    foregroundWindow: match[2],
    foregroundPid: Number(match[3]),
    foregroundIs: match[4],
    foregroundExe: match[5].trim() || null,
  };
}

// windows-fast-paste's wait for a free clipboard before Ctrl+V: how long, whether it
// gave up and pasted anyway, and the executables it saw holding the clipboard ("?" for
// one that opened it without a window). An older binary prints none.
const FAST_PASTE_CLIPBOARD_WAIT = /^CLIPBOARD_WAIT (\d+) busy=([01]) holders=(.*)$/m;

function parseHolders(list) {
  const value = (list || "").trim();
  return value && value !== "-" ? value.split(",") : [];
}

function parseClipboardWait(output) {
  const match = FAST_PASTE_CLIPBOARD_WAIT.exec(output || "");
  if (!match) return {};
  return {
    clipboardWaitMs: Number(match[1]),
    clipboardBusy: match[2] === "1",
    clipboardHolders: parseHolders(match[3]),
  };
}

// windows-fast-paste --await-read reports one line at a time; the format is described in
// resources/windows-fast-paste.c. Lines it doesn't know are ignored.
function parseWindowsPasteLine(rawLine) {
  const line = rawLine.replace(/\r$/, "");
  let match;
  if (line.startsWith("FOCUS ")) return { type: "focus", focus: parseFastPasteFocus(line) };
  if (line.startsWith("CLIPBOARD_WAIT ")) return { type: "wait", wait: parseClipboardWait(line) };
  if ((match = /^CLIPBOARD_MARKERS ([01])$/.exec(line))) {
    return { type: "markers", historyExcluded: match[1] === "1" };
  }
  if (
    (match =
      /^PASTE_READER pid=(\d+) session=(\d+) parent=(\d+) parentSession=(\d+) targetPid=(\d+) targetSession=(\d+) targetParent=(\d+) targetParentSession=(\d+)$/.exec(
        line
      ))
  ) {
    return {
      type: "reader",
      reader: {
        readerPid: Number(match[1]),
        readerSession: Number(match[2]),
        readerParentPid: Number(match[3]),
        readerParentSession: Number(match[4]),
        targetPid: Number(match[5]),
        targetSession: Number(match[6]),
        targetParentPid: Number(match[7]),
        targetParentSession: Number(match[8]),
      },
    };
  }
  if (line === "PASTE_INJECTING") return { type: "injecting" };
  if ((match = /^STRICT_TARGET_REFUSED (\S+)$/.exec(line))) {
    return { type: "refused", reason: match[1] };
  }
  // A window class may hold spaces ("Tauri Window"); the keys are the last word.
  if ((match = /^PASTE_(POSTED|OK) (.+) (\S+)$/.exec(line))) {
    return { type: match[1] === "OK" ? "ok" : "posted", windowClass: match[2], keys: match[3] };
  }
  if ((match = /^PASTE_READ (\d+) reader=(.*?) is=(\S+) holders=(.*)$/.exec(line))) {
    return {
      type: "verdict",
      verdict: {
        verdict: "read",
        readMs: Number(match[1]),
        readerExe: match[2] === "?" ? null : match[2],
        readerIs: match[3],
        holders: parseHolders(match[4]),
      },
    };
  }
  if ((match = /^PASTE_NOT_READ (unrendered )?holders=(.*)$/.exec(line))) {
    return {
      type: "verdict",
      verdict: { verdict: "not-read", rendered: !match[1], holders: parseHolders(match[2]) },
    };
  }
  if ((match = /^PASTE_REPLACED holders=(.*)$/.exec(line))) {
    return { type: "verdict", verdict: { verdict: "replaced", holders: parseHolders(match[1]) } };
  }
  return null;
}

// An await-read paste's terminal verdict, once the helper is done (`deliveryComplete`).
// A read by the target (or a child such as WebView2) is delivered. Zed opens
// the clipboard without a window, so its legitimate read is `unknown`; keep
// that one as delivered. The native helper promotes an allowlisted remote
// clipboard transport (currently msrdc.exe) to `transport`; it may be the
// first reader even when the eventual target later receives the text. Windows'
// Clipboard User Service reads for UWP editors through the foreground
// ApplicationFrameHost. That read is delivered only when the target was a
// writable UIA control at capture time and the reader and target share a user
// session. A broker read into a UWP list or another non-editor remains
// unconfirmed, as does any ordinary `other` or `self` read.
// Even a delivered read only proves that a process obtained the text, not
// that insertion succeeded. After PASTE_INJECTING all remaining outcomes are
// unconfirmed.
function windowsDeliveryOutcome(report, { targetEditable = false } = {}) {
  const verdict = report.verdict?.verdict;
  if (verdict === "read") {
    const relation = report.verdict.readerIs;
    const uwpBroker =
      targetEditable &&
      relation === "other" &&
      report.verdict.readerExe?.toLowerCase() === "svchost.exe" &&
      report.focus?.foregroundExe?.toLowerCase() === "applicationframehost.exe" &&
      report.posted?.windowClass?.toLowerCase() === "applicationframewindow" &&
      Number.isFinite(report.verdict.readerSession) &&
      report.verdict.readerSession === report.verdict.targetSession;
    const confirmedReader =
      relation === "target" ||
      relation === "child" ||
      relation === "unknown" ||
      relation === "transport" ||
      uwpBroker;
    return {
      delivered: confirmedReader,
      outcome: confirmedReader ? "read" : `read-${relation || "unknown"}`,
      readMs: report.verdict.readMs,
      readerIs: uwpBroker ? "uwp-broker" : relation,
    };
  }
  if (!report.posted) return { delivered: false, outcome: "helper-failed" };
  if (verdict === "not-read") return { delivered: false, outcome: "not-read" };
  if (verdict === "replaced") return { delivered: false, outcome: "replaced" };
  return { delivered: false, outcome: "no-verdict" };
}

// How long windows-fast-paste --await-read keeps the transcript waiting for the target
// to read it, counted from Ctrl+V, and the helper's own work around that budget:
// putting the transcript on a busy clipboard and waiting for a free one (up to 1 s
// each), focus restore, and rendering the transcript when nothing read it.
const WINDOWS_PASTE_READ_BUDGET_MS = 3000;
const WINDOWS_AWAIT_READ_MARGIN_MS = 3000;
// After the watchdog's kill, how long to wait for the helper's exit before deciding
// without its last lines.
const WINDOWS_PASTE_KILL_GRACE_MS = 1000;
// A plain paste: covers the helper's wait of up to 1 s for a free clipboard. An older
// helper, which neither waits nor says when it sends the keystroke, keeps 2 s.
const WINDOWS_PLAIN_PASTE_TIMEOUT_MS = 3500;
const WINDOWS_LEGACY_PASTE_TIMEOUT_MS = 2000;
const WINDOWS_CAPABILITIES_TIMEOUT_MS = 1000;
// Tags the transcript windows-fast-paste owns on the clipboard; keep in sync with
// PublishTranscript in resources/windows-fast-paste.c.
const WINDOWS_PASTE_SESSION_FORMAT = "OpenWhispr Paste Session";

const RESTORE_DELAYS = {
  // macOS restores just after the target reads the transcript, but never sooner
  // than `darwin` after ⌘V, so an early reader (a clipboard manager ignoring the
  // transient marker) can't trigger a restore before the target pastes.
  darwin_after_read: 50,
  darwin: 450,
  // Windows with --await-read: the same, never sooner than `win32_fast` after Ctrl+V.
  win32_after_read: 50,
  win32_fast: 500,
  win32_nircmd: 500,
  win32_pwsh: 500,
  linux: 800,
  linux_kde_wayland: 1200,
};

// VS Code can expose its class on Wayland without an X11 PID. In that case
// the process-based Electron check cannot recognize its integrated terminal.
// Match complete identities so unrelated apps containing "code" are unaffected.
const LINUX_VSCODE_CLASSES = new Set([
  "code",
  "code-insiders",
  "code - insiders",
  "code-oss",
  "code - oss",
  "com.microsoft.vscode",
]);

// Window classes that identify terminal emulators, which expect
// Ctrl+Shift+V/C instead of Ctrl+V/C. Mirrors terminal_classes in
// resources/linux-fast-paste.c — keep the two lists in sync.
const LINUX_TERMINAL_CLASSES = [
  "konsole",
  "gnome-terminal",
  "terminal",
  "kitty",
  "alacritty",
  "terminator",
  "xterm",
  "urxvt",
  "rxvt",
  "tilix",
  "terminology",
  "wezterm",
  "foot",
  "st",
  "yakuake",
  "ghostty",
  "guake",
  "tilda",
  "hyper",
  "tabby",
  "sakura",
  "warp",
  "termius",
  "waveterm",
  "ptyxis",
  "kgx",
  "org.gnome.console",
  "cosmicterm",
  "xst",
  "stterm",
];

// macOS reports localized app names rather than window classes, and iTerm2 has
// no entry above because it has no Linux window class. Matching it on Linux too
// is harmless — no such window class exists there.
const TERMINAL_SIGNATURES = [...LINUX_TERMINAL_CLASSES, "iterm"];

// Omarchy gives terminal-launched apps their own IDs instead of the emulator's
// class. Keep these prefixes in sync with resources/linux-fast-paste.c.
const OMARCHY_TERMINAL_PREFIXES = ["org.omarchy.", "tui."];

function isOmarchyTerminalSignature(signature) {
  const normalized = String(signature || "").toLowerCase();
  return OMARCHY_TERMINAL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function writeClipboardInRenderer(webContents, text) {
  if (!webContents || !webContents.executeJavaScript) {
    return Promise.reject(new Error("Invalid webContents for clipboard write"));
  }
  const escaped = JSON.stringify(text);
  return webContents.executeJavaScript(`navigator.clipboard.writeText(${escaped})`);
}

// wl-copy exits only once the compositor has taken the selection, a round trip a
// loaded or cold system can stretch past 50 ms. Where wl-copy is required (#2621), a
// write killed early holds the paste back, so it gets the other clipboard tools' 200 ms.
const WL_COPY_TIMEOUT_MS = 200;

// Linux refuses a single argument of 128 KiB or more (MAX_ARG_STRLEN). Reading stdin
// costs wl-copy a temp file and a `cat`, so only text that long goes that way, typed so
// wl-copy doesn't run xdg-mime to sniff it.
const MAX_ARG_BYTES = 128 * 1024;

function spawnWlCopy(flags, text) {
  if (Buffer.byteLength(text) < MAX_ARG_BYTES) {
    return spawnSync("wl-copy", [...flags, "--", text], { timeout: WL_COPY_TIMEOUT_MS });
  }
  return spawnSync("wl-copy", [...flags, "--type", "text/plain"], {
    input: text,
    timeout: WL_COPY_TIMEOUT_MS,
  });
}

class ClipboardManager {
  constructor() {
    this.accessibilityCache = { value: null, expiresAt: 0 };
    this.commandAvailabilityCache = new Map();
    this.nircmdPath = null;
    this.nircmdChecked = false;
    this.fastPastePath = null;
    this.fastPasteChecked = false;
    this.winFastPastePath = null;
    this.winFastPasteChecked = false;
    this._winFastPasteCapabilities = null;
    this.linuxFastPastePath = null;
    this.linuxFastPasteChecked = false;
    this.portalDenied = false;
    this.portalUnavailable = false;
    this.portalTokenPasteFailed = false;
    this.portalKeysymChecked = false;
    this.portalKeysymAvailable = false;
    this.portalFailed = false;
    this.uinputTimedOut = false;
    this.xtestTimedOut = false;
    this._kwinScriptPath = null;
    this.pasteQueue = Promise.resolve();

    process.on("exit", () => {
      if (this._kwinScriptPath) {
        try {
          fs.unlinkSync(this._kwinScriptPath);
        } catch {}
      }
    });
  }

  _isWayland() {
    if (process.platform !== "linux") return false;
    const { isWayland } = getLinuxSessionInfo();
    return isWayland;
  }

  // Where wl-copy is required, a missing one holds back every paste, so its
  // absence is probed again there instead of read from the cache: a wl-copy
  // installed after a held-back paste is used by the next one.
  _wlCopyExists() {
    if (
      this.commandAvailabilityCache.get("wl-copy")?.exists === false &&
      getLinuxSessionInfo().requiresWlCopy
    ) {
      this.commandAvailabilityCache.delete("wl-copy");
    }
    return this.commandExists("wl-copy");
  }

  // True when wl-copy wrote the Wayland clipboard; every other path only reaches
  // XWayland's.
  _writeClipboardWayland(text, webContents) {
    if (this._wlCopyExists()) {
      try {
        const result = spawnWlCopy([], text);
        if (result.status === 0) {
          clipboard.writeText(text);
          return true;
        }
      } catch {}
    }

    if (webContents && !webContents.isDestroyed()) {
      writeClipboardInRenderer(webContents, text).catch(() => {});
    }

    clipboard.writeText(text);
    return false;
  }

  // PRIMARY selection (X11's "highlight to copy") is what terminals like alacritty,
  // foot, konsole, xterm, and st bind Shift+Insert to. Mirror the transcription
  // there so Shift+Insert pastes reliably regardless of which selection the
  // terminal uses. Falls through wl-copy → xclip → xsel → Electron's selection
  // target so we cover Wayland, X11, and XWayland setups. True when wl-copy wrote
  // the Wayland primary selection.
  _writePrimarySelection(text) {
    const { isWayland, isKde } = getLinuxSessionInfo();
    if (process.platform !== "linux" && !isWayland) return false;

    if (isWayland && this.commandExists("wl-copy")) {
      try {
        const result = spawnWlCopy(["--primary"], text);
        if (result.status === 0) {
          // KDE can leave XWayland's selection out of sync with Wayland's, so write both.
          if (isKde) clipboard.writeText(text, "selection");
          return true;
        }
      } catch {}
    }

    if (this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "primary"], {
          input: text,
          timeout: 200,
        });
        if (result.status === 0) return false;
      } catch {}
    }

    if (this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--primary", "--input"], {
          input: text,
          timeout: 200,
        });
        if (result.status === 0) return false;
      } catch {}
    }

    try {
      clipboard.writeText(text, "selection");
    } catch {}
    return false;
  }

  _readPrimarySelection() {
    if (process.platform !== "linux") return null;

    const { isWayland } = getLinuxSessionInfo();

    if (isWayland && this.commandExists("wl-paste")) {
      try {
        const result = spawnSync("wl-paste", ["--primary", "--no-newline"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    if (this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "primary", "-o"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    if (this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--primary", "--output"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    try {
      return clipboard.readText("selection") || "";
    } catch {}
    return null;
  }

  // A text type, so a copied image never comes back as raw bytes.
  _readWaylandClipboardText(type = "text") {
    if (!this._isWayland() || !this.commandExists("wl-paste")) return null;
    try {
      const result = spawnSync("wl-paste", ["--no-newline", "--type", type], { timeout: 200 });
      if (result.status === 0) return result.stdout.toString();
    } catch {}
    return null;
  }

  // Accepts a Linux window class or a macOS app name. A short name like "st" would
  // match inside unrelated names ("com.system76.CosmicEdit"), so it must be a whole word.
  isTerminalSignature(signature) {
    if (!signature) return false;
    if (isOmarchyTerminalSignature(signature)) return true;
    const normalized = String(signature).toLowerCase();
    const words = normalized.split(/[^a-z0-9]+/);
    return TERMINAL_SIGNATURES.some((term) =>
      term.length > 2 ? normalized.includes(term) : words.includes(term)
    );
  }

  isLinuxTerminalWindowClass(windowClass) {
    return this.isTerminalSignature(windowClass);
  }

  // Selection capture (SelectionManager) seeds a sentinel and polls until a
  // synthetic copy replaces it. On Wayland — KDE especially — the X11 and
  // Wayland clipboards can be desynced, so write and read BOTH sides; a value
  // appearing on either side counts.
  _writeClipboardTextAll(text) {
    if (this._isWayland() && this.commandExists("wl-copy")) {
      try {
        spawnSync("wl-copy", ["--", text], { timeout: 200 });
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xclip")) {
      try {
        spawnSync("xclip", ["-selection", "clipboard"], { input: text, timeout: 200 });
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xsel")) {
      try {
        spawnSync("xsel", ["--clipboard", "--input"], { input: text, timeout: 200 });
      } catch {}
    }
    clipboard.writeText(text);
  }

  _readClipboardTextAll() {
    const texts = [];
    if (this._isWayland() && this.commandExists("wl-paste")) {
      try {
        const result = spawnSync("wl-paste", ["--no-newline"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "clipboard", "-o"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--clipboard", "--output"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    try {
      texts.push(clipboard.readText());
    } catch {}
    return [...new Set(texts.filter((text) => typeof text === "string"))];
  }

  getNircmdPath() {
    if (this.nircmdChecked) {
      return this.nircmdPath;
    }

    this.nircmdChecked = true;

    if (process.platform !== "win32") {
      return null;
    }

    const possiblePaths = [
      ...(process.resourcesPath ? [path.join(process.resourcesPath, "bin", "nircmd.exe")] : []),
      path.join(__dirname, "..", "..", "resources", "bin", "nircmd.exe"),
      path.join(process.cwd(), "resources", "bin", "nircmd.exe"),
    ];

    for (const nircmdPath of possiblePaths) {
      try {
        if (fs.existsSync(nircmdPath)) {
          this.safeLog(`✅ Found nircmd.exe at: ${nircmdPath}`);
          this.nircmdPath = nircmdPath;
          return nircmdPath;
        }
      } catch {}
    }

    this.safeLog("⚠️ nircmd.exe not found, will use PowerShell fallback");
    return null;
  }

  getNircmdStatus() {
    if (process.platform !== "win32") {
      return { available: false, reason: "Not Windows" };
    }
    const nircmdPath = this.getNircmdPath();
    return {
      available: !!nircmdPath,
      path: nircmdPath,
    };
  }

  _resolveNativeBinary(binaryName, platform, cacheKeyChecked, cacheKeyPath) {
    if (this[cacheKeyChecked]) {
      return this[cacheKeyPath];
    }
    this[cacheKeyChecked] = true;

    if (process.platform !== platform) {
      return null;
    }

    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", binaryName),
      path.join(__dirname, "..", "..", "resources", binaryName),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryName),
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "resources", binaryName),
        path.join(process.resourcesPath, "resources", "bin", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", binaryName),
      ].forEach((candidate) => candidates.add(candidate));
    }

    for (const candidate of candidates) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.isFile()) {
          try {
            fs.accessSync(candidate, fs.constants.X_OK);
          } catch {
            fs.chmodSync(candidate, 0o755);
          }
          this[cacheKeyPath] = candidate;
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  resolveFastPasteBinary() {
    return this._resolveNativeBinary(
      "macos-fast-paste",
      "darwin",
      "fastPasteChecked",
      "fastPastePath"
    );
  }

  resolveWindowsFastPasteBinary() {
    return this._resolveNativeBinary(
      "windows-fast-paste.exe",
      "win32",
      "winFastPasteChecked",
      "winFastPastePath"
    );
  }

  resolveLinuxFastPasteBinary() {
    return this._resolveNativeBinary(
      "linux-fast-paste",
      "linux",
      "linuxFastPasteChecked",
      "linuxFastPastePath"
    );
  }

  _isYdotoolDaemonRunning() {
    const uid = process.getuid?.();
    const socketPaths = [
      process.env.YDOTOOL_SOCKET,
      uid != null ? `/run/user/${uid}/.ydotool_socket` : null,
      "/tmp/.ydotool_socket",
    ].filter(Boolean);

    for (const socketPath of socketPaths) {
      try {
        fs.accessSync(socketPath, fs.constants.W_OK);
        // Export so spawned ydotool clients inherit this socket instead of their own default.
        process.env.YDOTOOL_SOCKET = socketPath;
        return true;
      } catch {}
    }

    try {
      return spawnSync("pidof", ["ydotoold"], { timeout: 1000 }).status === 0;
    } catch {
      return false;
    }
  }

  _isYdotoolLegacy() {
    if (this._ydotoolLegacyChecked !== undefined) return this._ydotoolLegacyChecked;
    try {
      const result = spawnSync("ydotool", ["help"], { stdio: "pipe", timeout: 2000 });
      const output = (result.stdout?.toString() || "") + (result.stderr?.toString() || "");
      // ydotool 1.0.x has 'bakers' subcommand that 0.1.x doesn't
      this._ydotoolLegacyChecked = !output.includes("bakers");
    } catch {
      this._ydotoolLegacyChecked = false;
    }
    debugLogger.debug(
      "ydotool version detection",
      { legacy: this._ydotoolLegacyChecked },
      "clipboard"
    );
    return this._ydotoolLegacyChecked;
  }

  _canAccessUinput({ refresh = false } = {}) {
    if (process.platform !== "linux") return false;
    const now = Date.now();
    if (!refresh && this._uinputCache && now < this._uinputCache.expiresAt) {
      return this._uinputCache.accessible;
    }
    let accessible = false;
    try {
      fs.accessSync("/dev/uinput", fs.constants.W_OK);
      accessible = true;
    } catch {}
    this._uinputCache = { accessible, expiresAt: now + 30000 };
    return accessible;
  }

  _getPortalTokenPath() {
    const cacheDir = path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
      "openwhispr"
    );
    return path.join(cacheDir, "portal-paste-token");
  }

  _readPortalToken() {
    try {
      return fs.readFileSync(this._getPortalTokenPath(), "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  _savePortalToken(token) {
    try {
      const tokenPath = this._getPortalTokenPath();
      const dir = path.dirname(tokenPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(tokenPath, token);
    } catch (err) {
      debugLogger.warn("Failed to save portal-paste token", { error: err.message }, "clipboard");
    }
  }

  _runPortalPaste(fastPasteBinary, { shiftInsert = false, terminal = false, copy = false } = {}) {
    return new Promise((resolve, reject) => {
      const args = ["--portal"];
      if (copy) args.push("--copy");
      if (shiftInsert) args.push("--shift-insert");
      else if (terminal) args.push("--terminal");

      const restoreToken = this._readPortalToken();
      if (restoreToken) {
        args.push("--restore-token", restoreToken);
      }

      debugLogger.debug(
        "Attempting linux-fast-paste --portal (RemoteDesktop D-Bus)",
        { binary: fastPasteBinary, hasToken: !!restoreToken },
        "clipboard"
      );

      const proc = spawn(fastPasteBinary, args);
      let stdout = "";
      let stderr = "";

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      proc.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      let timedOut = false;
      // 15s only for the first grant (no token yet) so the permission dialog has
      // time. With a saved token the session is pre-approved, so fail fast instead
      // of hanging on a stale RemoteDesktop session that no longer responds (#1614).
      const timeoutMs = restoreToken ? 2500 : 15000;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess(proc, "SIGKILL");
      }, timeoutMs);

      proc.on("close", (code) => {
        if (timedOut) return reject(new Error("linux-fast-paste --portal timed out"));
        clearTimeout(timeoutId);
        const newToken = stdout.trim();
        if (newToken) {
          this._savePortalToken(newToken);
        }
        if (code === 0) {
          resolve(newToken || null);
        } else if (code === 3) {
          // User explicitly clicked "Deny" in the portal dialog.
          reject(new Error("portal-denied"));
        } else if (code === 5) {
          reject(new Error("portal support not compiled in"));
        } else if (code === 6) {
          reject(new Error("portal symbolic keyboard input unavailable"));
        } else {
          reject(
            new Error(
              `linux-fast-paste --portal exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
            )
          );
        }
      });

      proc.on("error", (error) => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        reject(error);
      });
    });
  }

  _detectKdeWindowClass() {
    if (this.commandExists("kdotool")) {
      try {
        const idResult = spawnSync("kdotool", ["getactivewindow"], { timeout: 1000 });
        if (idResult.status === 0) {
          const winId = idResult.stdout.toString().trim();
          const classResult = spawnSync("kdotool", ["getwindowclassname", winId], {
            timeout: 1000,
          });
          if (classResult.status === 0) {
            const cls = classResult.stdout.toString().toLowerCase().trim();
            if (cls) return cls;
          }
        }
      } catch {}
    }

    // Fallback (KDE 5 and 6): load a tiny script into KWin via D-Bus that
    // prints the active window's resourceClass to the journal, read it back.
    const qdbus = ["qdbus6", "qdbus"].find((cmd) => this.commandExists(cmd));
    if (qdbus) {
      const journalMarker = `OW_CLASS_${process.pid}`;
      try {
        if (!this._kwinScriptPath) {
          this._kwinScriptPath = path.join(os.tmpdir(), `kwin-active-class-${process.pid}.js`);
          fs.writeFileSync(
            this._kwinScriptPath,
            `print("${journalMarker}:" + (workspace.activeWindow ? workspace.activeWindow.resourceClass : ""))`
          );
        }
        const loadResult = spawnSync(
          qdbus,
          ["org.kde.KWin", "/Scripting", "loadScript", this._kwinScriptPath],
          { timeout: 1000, stdio: "pipe" }
        );
        if (loadResult.status === 0) {
          const scriptId = loadResult.stdout.toString().trim();
          spawnSync(qdbus, ["org.kde.KWin", `/Scripting/Script${scriptId}`, "run"], {
            timeout: 1000,
            stdio: "pipe",
          });
          // KWin script executes in the compositor; brief pause lets the journal flush.
          spawnSync("sleep", ["0.03"], { timeout: 100 });

          const baseJournalArgs = [
            // KDE 6 logs KWin output under this identifier
            "--identifier=kwin_wayland_wrapper",
            "--since=3 seconds ago",
            "-n",
            "5",
            "--no-pager",
            "-o",
            "cat",
          ];

          let windowClass = null;
          // Try user journal first; fall back to system journal when
          // /var/log/journal/ is missing and entries land there instead.
          for (const prefix of [["--user"], []]) {
            const journalResult = spawnSync("journalctl", [...prefix, ...baseJournalArgs], {
              timeout: 1000,
              stdio: "pipe",
            });
            if (journalResult.status === 0) {
              const lines = journalResult.stdout.toString().split("\n");
              for (let i = lines.length - 1; i >= 0; i--) {
                const idx = lines[i].indexOf(`${journalMarker}:`);
                if (idx !== -1) {
                  const cls = lines[i]
                    .slice(idx + journalMarker.length + 1)
                    .trim()
                    .toLowerCase();
                  if (cls) {
                    windowClass = cls;
                    break;
                  }
                }
              }
              if (windowClass) break;
            }
          }

          spawnSync(qdbus, ["org.kde.KWin", `/Scripting/Script${scriptId}`, "stop"], {
            timeout: 1000,
            stdio: "pipe",
          });

          if (windowClass) return windowClass;
        }
      } catch (err) {
        debugLogger.warn("KWin script fallback failed", { error: err?.message }, "clipboard");
      }
    }

    return null;
  }

  _detectHyprlandWindowClass() {
    if (!this.commandExists("hyprctl")) return null;
    try {
      const result = spawnSync("hyprctl", ["activewindow", "-j"], { timeout: 1000 });
      if (result.status !== 0) return null;
      const win = JSON.parse(result.stdout.toString());
      return win.class?.toLowerCase() || null;
    } catch (err) {
      debugLogger.warn("hyprctl window detection failed", { error: err?.message }, "clipboard");
      return null;
    }
  }

  // A paste or copy chord injected while the user still holds a modifier reaches
  // the target as a different shortcut (Super+Ctrl+V), and the text is lost.
  // Resolves { state, waitedMs }: "released" (waitedMs > 0 when it had to wait),
  // "held" once the wait runs out, or "unknown" when the key state can't be read,
  // in which case the caller proceeds as it always has.
  _awaitModifierRelease() {
    const unknown = { state: "unknown", waitedMs: 0 };
    const binary = this.resolveLinuxFastPasteBinary();
    if (!binary) return Promise.resolve(unknown);

    return new Promise((resolve) => {
      // --capabilities comes first so an older binary that doesn't know the wait
      // flag prints its capabilities and exits instead of falling through to a paste.
      const proc = spawn(binary, [
        "--capabilities",
        "--await-modifier-release",
        String(MODIFIER_RELEASE_WAIT_MS),
      ]);
      let stdout = "";
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess(proc, "SIGKILL");
        resolve(unknown);
      }, MODIFIER_RELEASE_WAIT_MS + 1000);

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      proc.on("close", () => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        const [, state = "unknown", waitedMs = "0"] =
          stdout.match(/^MODIFIERS (released|held|unknown) (\d+)$/m) || [];
        if (state === "held" || Number(waitedMs) > 0) {
          debugLogger.info("Waited for held modifier keys", { state, waitedMs }, "clipboard");
        }
        // "unknown" (no /dev/input access on Wayland, or a helper too old for the
        // flag) means the wait is inert; say so once so support can tell it apart
        // from a genuine "released".
        if (state === "unknown" && !this._modifierStateUnreadableLogged) {
          this._modifierStateUnreadableLogged = true;
          debugLogger.info(
            "Modifier key state unreadable, pasting without waiting",
            { isWayland: getLinuxSessionInfo().isWayland, helperOutput: stdout.trim() },
            "clipboard"
          );
        }
        resolve({ state, waitedMs: Number(waitedMs) });
      });

      proc.on("error", () => {
        clearTimeout(timeoutId);
        resolve(unknown);
      });
    });
  }

  _runLinuxPasteCommand(command, args, label, { expectedOutput } = {}) {
    return new Promise((resolve, reject) => {
      debugLogger.debug("Attempting Linux paste command", { command, args, label }, "clipboard");
      const proc = spawn(command, args);
      let stdout = "";
      let stderr = "";
      let timedOut = false;

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      proc.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess(proc, "SIGKILL");
        reject(new Error(`${label} timed out`));
      }, 2000);

      proc.on("close", (code) => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        const output = stdout.trim();
        if (code === 0 && (expectedOutput === undefined || output === expectedOutput)) {
          resolve();
        } else {
          const errorOutput = stderr.trim() || output;
          reject(
            new Error(`${label} exited with code ${code}${errorOutput ? `: ${errorOutput}` : ""}`)
          );
        }
      });

      proc.on("error", (error) => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        reject(error);
      });
    });
  }

  _saveClipboard() {
    const formats = clipboard.availableFormats();
    const data = {};

    const text = clipboard.readText();
    if (text) data.text = text;

    if (formats.includes("text/html")) {
      const html = clipboard.readHTML();
      if (html) data.html = html;
    }

    if (formats.includes("text/rtf") || formats.includes("public.rtf")) {
      const rtf = clipboard.readRTF();
      if (rtf) data.rtf = rtf;
    }

    if (formats.some((f) => f.startsWith("image/"))) {
      const image = clipboard.readImage();
      if (image && !image.isEmpty()) data.image = image;
    }

    const keys = Object.keys(data);
    // A Wayland app's copy can leave an older X11 owner in place on KWin,
    // and the KDE restore writes the Wayland clipboard too. Plain text only: `--type text`
    // falls back to the html that Chromium offers with a copied image. A Wayland-only copy
    // with no plain text (a Spectacle screenshot) isn't saved, so it comes back as X11's text.
    if (keys.length > 0 && getLinuxSessionInfo().isKde) {
      const waylandText = this._readWaylandClipboardText("text/plain;charset=utf-8");
      if (waylandText && waylandText !== text) return { type: "text", data: waylandText };
    }
    if (keys.length === 1 && keys[0] === "image") {
      return { type: "image", data: data.image };
    }
    if (keys.length === 1 && keys[0] === "text") {
      return { type: "text", data: data.text };
    }
    if (keys.length > 0) return { type: "formats", data };

    // The app runs on XWayland, and the compositor refuses its reads of a native
    // Wayland app's clipboard while a Wayland window is focused (KWin does). Saving
    // that empty read would make the restore wipe the user's clipboard (#2055).
    return { type: "text", data: this._readWaylandClipboardText() ?? text };
  }

  _restoreClipboard(original) {
    if (!original) return;
    // The KDE save trusts Wayland text that differs from X11's, so replace the transcript or
    // sentinel left there. X11 goes last, so KWin 6.0.3+ bridges the rich original to Wayland.
    if (original.type !== "text" && getLinuxSessionInfo().isKde) {
      this._writeClipboardWayland(original.data.text ?? "");
    }
    if (original.type === "formats") {
      clipboard.write(original.data);
    } else if (original.type === "image") {
      clipboard.writeImage(original.data);
    } else {
      clipboard.writeText(original.data);
    }
    this.safeLog("🔄 Clipboard restored");
  }

  async _restoreClipboardAfterDelay(
    original,
    { delayMs, expectedText, expectedSession, sessionFormat, restore } = {}
  ) {
    if (!original) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));

    const holdsSession =
      typeof expectedSession === "string" &&
      this._holdsPasteSession(expectedSession, sessionFormat);
    // An app that rewrote the transcript (a format stripper) drops the session tag,
    // so the text check still applies.
    if (!holdsSession && typeof expectedText === "string") {
      let currentText = null;
      try {
        currentText = clipboard.readText();
      } catch {}

      if (currentText !== expectedText) {
        debugLogger.debug(
          "Skipping clipboard restore because clipboard changed",
          {
            expectedLength: expectedText.length,
            currentLength: typeof currentText === "string" ? currentText.length : null,
          },
          "clipboard"
        );
        return;
      }
    }

    if (restore) {
      restore();
      this._logClipboardRestored(original, delayMs);
      return;
    }

    this._restoreClipboard(original);
    this._logClipboardRestored(original, delayMs);
  }

  // What came back, by kind only (an image restored after a late read pastes as
  // nothing visible in a text field): never its content.
  _logClipboardRestored(original, delayMs) {
    debugLogger.debug(
      "Clipboard restored",
      {
        delayMs,
        restoredType: original.type,
        ...(original.type === "formats" ? { restoredFormats: Object.keys(original.data) } : {}),
        ...(original.type === "text" ? { restoredEmpty: !original.data } : {}),
      },
      "clipboard"
    );
  }

  // Reading the tag never requests the transcript itself, which would count as the
  // target's read (measured on Windows: Electron's readBuffer of the tag leaves the
  // helper's promise unrendered), and it still holds when the binary died before
  // handing it over. A Windows memory block may run past the tag in NULs.
  _holdsPasteSession(session, format = PASTE_SESSION_TYPE) {
    try {
      return clipboard.readBuffer(format).toString("utf8").replace(/\0+$/, "") === session;
    } catch {
      return false;
    }
  }

  safeLog(...args) {
    if (process.env.NODE_ENV === "development") {
      try {
        console.log(...args);
      } catch (error) {
        // Silently ignore EPIPE errors in logging
        if (error.code !== "EPIPE") {
          process.stderr.write(`Log error: ${error.message}\n`);
        }
      }
    }
  }

  commandExists(cmd) {
    const now = Date.now();
    const cached = this.commandAvailabilityCache.get(cmd);
    if (cached && now < cached.expiresAt) {
      return cached.exists;
    }
    try {
      const res = spawnSync("sh", ["-c", `command -v ${cmd}`], {
        stdio: "ignore",
      });
      const exists = res.status === 0;
      this.commandAvailabilityCache.set(cmd, {
        exists,
        expiresAt: now + CACHE_TTL_MS,
      });
      return exists;
    } catch {
      this.commandAvailabilityCache.set(cmd, {
        exists: false,
        expiresAt: now + CACHE_TTL_MS,
      });
      return false;
    }
  }

  async pasteText(text, options = {}) {
    return this._runClipboardOperation(
      () => this._pasteText(text, options),
      (result) => result?.restoreComplete
    );
  }

  async runClipboardOperation(operation) {
    return this._runClipboardOperation(operation);
  }

  async _runClipboardOperation(operation, completionForResult = null) {
    const previousPaste = this.pasteQueue.catch(() => {});
    let markRestoreComplete;
    const restoreGate = new Promise((resolve) => {
      markRestoreComplete = resolve;
    });

    this.pasteQueue = previousPaste.then(() => restoreGate).catch(() => {});
    await previousPaste;

    try {
      const result = await operation();
      const completion = completionForResult ? completionForResult(result) : null;
      Promise.resolve(completion).then(markRestoreComplete, markRestoreComplete);
      return result;
    } catch (error) {
      markRestoreComplete();
      throw error;
    }
  }

  async _pasteText(text, options = {}) {
    const startTime = Date.now();
    const platform = process.platform;
    let method = "unknown";
    const webContents = options.webContents;
    const allowClipboardFallback = options.allowClipboardFallback === true;
    // Every paste attempt has its own short id in the logs, beside what the caller
    // correlates it with (the dictation's History row, client id and run).
    const correlation = {
      ...(options.correlation || {}),
      pasteAttemptId: options.correlation?.pasteAttemptId || newPasteAttemptId(),
    };

    try {
      const shouldRestore = options.restoreClipboard !== false;
      const originalClipboard = shouldRestore ? this._saveClipboard() : null;
      const originalPrimary =
        platform === "linux" && shouldRestore ? this._readPrimarySelection() : null;
      if (shouldRestore) {
        this.safeLog("💾 Saved original clipboard:", originalClipboard.type);
      }

      // A restored macOS paste hands the transcript to the fast-paste binary, which
      // puts it on the pasteboard as a transient, this-Mac-only promise; a plain write
      // here would let clipboard managers and Universal Clipboard pick it up.
      const fastPasteHoldsTranscript =
        platform === "darwin" && shouldRestore && !!this.resolveFastPasteBinary();
      // On Windows a helper with --await-read owns it the same way, kept out of
      // clipboard history; an older helper pastes what Electron wrote. A helper with
      // clipboard-wait-v1 says when its keystroke goes out (PASTE_INJECTING).
      const windowsCapabilities =
        platform === "win32" ? await this._windowsFastPasteCapabilities() : null;
      const windowsAwaitRead = shouldRestore && !!windowsCapabilities?.has("await-read-v1");

      // Apps paste the clipboard; terminals given Shift+Insert (niri always sends it)
      // paste the primary selection.
      const waylandWrites = { clipboard: false, primary: false };
      if (platform === "linux") {
        if (this._isWayland()) {
          waylandWrites.clipboard = this._writeClipboardWayland(text, webContents);
        } else {
          clipboard.writeText(text);
        }
        waylandWrites.primary = this._writePrimarySelection(text);
      } else if (!fastPasteHoldsTranscript && !windowsAwaitRead) {
        clipboard.writeText(text);
      }
      this.safeLog("📋 Text copied to clipboard:", logText(text));

      let pasteResult = { restoreComplete: Promise.resolve() };

      if (platform === "darwin") {
        method = this.resolveFastPasteBinary() ? "cgevent" : "applescript";
        this.safeLog("🔍 Checking accessibility permissions for paste operation...");
        const hasPermissions = await this.checkAccessibilityPermissions(
          allowClipboardFallback || options.silentAccessibilityCheck === true
        );

        if (!hasPermissions) {
          if (fastPasteHoldsTranscript) clipboard.writeText(text);
          this.safeLog("⚠️ No accessibility permissions - text copied to clipboard only");
          if (allowClipboardFallback) {
            this.safeLog("✅ Clipboard fallback used (manual paste required)");
            return {
              restoreComplete: Promise.resolve(),
              pasted: false,
              reason: "accessibility-missing",
            };
          }
          const errorMsg =
            "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
          throw Object.assign(new Error(errorMsg), {
            code: "ACCESSIBILITY_PERMISSION_REQUIRED",
            clipboardCopied: true,
          });
        }

        this.safeLog("✅ Permissions granted, attempting to paste...");
        try {
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        } catch (firstError) {
          if (firstError?.pasteMayHavePosted) throw firstError;
          this.safeLog("⚠️ First paste attempt failed, retrying...", firstError?.message);
          clipboard.writeText(text);
          await new Promise((r) => setTimeout(r, 200));
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        }
      } else if (platform === "win32") {
        const winFastPaste = this.resolveWindowsFastPasteBinary();
        if (winFastPaste) {
          method = "sendinput";
        } else {
          const nircmdPath = this.getNircmdPath();
          method = nircmdPath ? "nircmd" : "powershell";
        }
        pasteResult = await this.pasteWindows(originalClipboard, {
          expectedClipboardText: text,
          targetWindow: options.targetWindow,
          targetEditable: options.targetEditable,
          awaitRead: windowsAwaitRead,
          announcesInjecting: !!windowsCapabilities?.has("clipboard-wait-v1"),
          correlation,
        });
      } else if (
        getLinuxSessionInfo().requiresWlCopy &&
        !(waylandWrites.clipboard && waylandWrites.primary)
      ) {
        // Wayland apps here read only what wl-copy wrote: a selection it didn't write
        // is stale, and a chord could paste it. The text stays unrestored.
        const reason = this.commandExists("wl-copy") ? "wl-copy-failed" : "wl-copy-missing";
        debugLogger.warn(
          "Wayland selections not written, leaving the text unpasted",
          { reason, written: waylandWrites },
          "clipboard"
        );
        pasteResult = { pasted: false, reason, restoreComplete: Promise.resolve() };
      } else {
        pasteResult = await this.pasteLinux(originalClipboard, {
          ...options,
          originalPrimary,
          expectedClipboardText: text,
        });
        method = pasteResult?.method || "linux-tools";
      }

      this.safeLog("✅ Paste operation complete", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        textLength: text.length,
      });
      return pasteResult || { restoreComplete: Promise.resolve() };
    } catch (error) {
      this.safeLog("❌ Paste operation failed", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }
  }

  async pasteMacOS(originalClipboard, options = {}) {
    const fastPasteBinary = this.resolveFastPasteBinary();
    const useFastPaste = !!fastPasteBinary;
    const pasteDelay = options.fromStreaming ? (useFastPaste ? 15 : 50) : PASTE_DELAYS.darwin;
    const text = options.expectedClipboardText;
    // Only a restore needs to know when the target read the transcript.
    const session =
      useFastPaste && originalClipboard != null && typeof text === "string" ? randomUUID() : null;

    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const pasteProcess = useFastPaste
          ? spawn(
              fastPasteBinary,
              session ? ["--await-read", String(PASTE_READ_BUDGET_MS), "--session", session] : []
            )
          : spawn("osascript", [
              "-e",
              'tell application "System Events" to key code 9 using command down',
            ]);

        let output = "";
        let errorOutput = "";
        let hasTimedOut = false;
        // Set once the binary reports the transcript going out (⌘V posted, or typing
        // begun). From then on it is never retried or handed to osascript, either of
        // which would paste it twice.
        let settleRead = null;
        // Before that, a failed binary leaves the transcript for the fallback or the user.
        const keepTranscript = () => {
          if (session) clipboard.writeText(text);
        };

        if (session) {
          // An older binary exits without reading the transcript.
          pasteProcess.stdin.on("error", () => {});
          pasteProcess.stdin.end(text);
        }

        pasteProcess.stdout.on("data", (data) => {
          output += data.toString();
          const posted = !settleRead && PASTE_POSTED.exec(output);
          if (!posted) return;
          const method = posted[1] ? "typed" : "cgevent";
          const read = new Promise((resolveRead) => {
            settleRead = resolveRead;
          });
          resolve({
            method,
            restoreComplete: read.then((verdict) => {
              debugLogger.debug(
                "Fast paste finished",
                { method, verdict: verdict ?? "none" },
                "clipboard"
              );
              return session
                ? this._restoreAfterPasteRead(
                    originalClipboard,
                    { session, expectedText: text },
                    verdict
                  )
                : undefined;
            }),
          });
        });

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(code === 0 ? (output.match(PASTE_READ_VERDICT)?.[0] ?? null) : null);
            return;
          }

          if (code === 0) {
            this.safeLog(`Text pasted successfully via ${useFastPaste ? "CGEvent" : "osascript"}`);
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: RESTORE_DELAYS.darwin,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else if (useFastPaste && code === 3) {
            keepTranscript();
            this.safeLog("CGEvent paste could not resolve the active keyboard layout", {
              stderr: errorOutput.trim(),
            });
            reject(
              new Error(
                "Paste could not resolve the active keyboard layout. Text is copied to clipboard - please paste manually with Cmd+V."
              )
            );
          } else if (useFastPaste) {
            this.safeLog(
              code === 2
                ? "CGEvent binary lacks accessibility trust, falling back to osascript"
                : `CGEvent paste failed (code ${code}), falling back to osascript`,
              { stderr: errorOutput.trim() }
            );
            keepTranscript();
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else {
            this.accessibilityCache = { value: null, expiresAt: 0 };
            const stderr = errorOutput.trim();
            const errorMsg = `Paste failed (code ${code}${stderr ? `: ${stderr}` : ""}). Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(null);
            return;
          }
          if (useFastPaste) {
            keepTranscript();
            this.safeLog("CGEvent paste error, falling back to osascript");
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else {
            const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        const timeoutId = setTimeout(
          () => {
            hasTimedOut = true;
            killProcess(pasteProcess, "SIGKILL");
            pasteProcess.removeAllListeners();
            if (settleRead) {
              settleRead(null);
              return;
            }
            keepTranscript();
            const errorMsg =
              "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V.";
            // PASTE_POSTED may be waiting unread in the pipe, so retrying could paste twice.
            reject(Object.assign(new Error(errorMsg), { pasteMayHavePosted: useFastPaste }));
          },
          session ? PASTE_READ_BUDGET_MS + FAST_PASTE_TIMEOUT_MS : FAST_PASTE_TIMEOUT_MS
        );
      }, pasteDelay);
    });
  }

  // `PASTE_READ <ms>`: shortly after the read, but no sooner than the plain delay after
  // ⌘V. Nothing read in the budget, or replaced: at once. No verdict: the plain delay.
  // Typed (a Chromium browser): the pasteboard never left the user's clipboard.
  _restoreAfterPasteRead(originalClipboard, { session, expectedText }, verdict) {
    if (verdict === "PASTE_TYPED") return Promise.resolve();
    const readMs = /^PASTE_READ (\d+)$/.exec(verdict ?? "")?.[1];
    let delayMs = RESTORE_DELAYS.darwin;
    if (readMs != null) {
      delayMs = Math.max(RESTORE_DELAYS.darwin_after_read, RESTORE_DELAYS.darwin - Number(readMs));
    } else if (verdict) {
      delayMs = 0;
    }
    debugLogger.debug("Clipboard restore scheduled", { restoreDelayMs: delayMs }, "clipboard");
    return this._restoreClipboardAfterDelay(originalClipboard, {
      delayMs,
      expectedSession: session,
      expectedText,
    });
  }

  async pasteMacOSWithOsascript(originalClipboard, options = {}) {
    return new Promise((resolve, reject) => {
      const pasteProcess = spawn("osascript", [
        "-e",
        'tell application "System Events" to key code 9 using command down',
      ]);

      let hasTimedOut = false;

      pasteProcess.on("close", (code) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();

        if (code === 0) {
          this.safeLog("Text pasted successfully via osascript fallback");
          if (originalClipboard != null) {
            resolve({
              restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                delayMs: RESTORE_DELAYS.darwin,
                expectedText: options.expectedClipboardText,
              }),
            });
          } else {
            resolve({ restoreComplete: Promise.resolve() });
          }
        } else {
          this.accessibilityCache = { value: null, expiresAt: 0 };
          const errorMsg = `Paste failed (code ${code}). Text is copied to clipboard - please paste manually with Cmd+V.`;
          reject(new Error(errorMsg));
        }
      });

      pasteProcess.on("error", (error) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();
        const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
        reject(new Error(errorMsg));
      });

      const timeoutId = setTimeout(() => {
        hasTimedOut = true;
        killProcess(pasteProcess, "SIGKILL");
        pasteProcess.removeAllListeners();
        reject(
          new Error(
            "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V."
          )
        );
      }, 3000);
    });
  }

  async pasteWindows(originalClipboard, options = {}) {
    const fastPastePath = this.resolveWindowsFastPasteBinary();

    if (fastPastePath && options.awaitRead) {
      return this.pasteWithFastPasteAwaitRead(fastPastePath, originalClipboard, options);
    }
    if (fastPastePath) {
      return this.pasteWithFastPaste(fastPastePath, originalClipboard, options);
    }

    // Await-read left the transcript to the helper, which isn't there after all.
    if (options.awaitRead) clipboard.writeText(options.expectedClipboardText);
    return this.pasteWithNircmdOrPowerShell(originalClipboard, options);
  }

  // The dictation card's Retry of a paste nobody read (pasteRecovery.js), behind any
  // paste or restore still in flight. Only into `targetWindow`, still owned by process
  // `targetPid` (--strict-target), with the transcript handed over by --await-read so
  // the user's clipboard comes back: never the window in front, nircmd or PowerShell.
  // Resolves `{ pasted: false, reason: "paste-target-unavailable" }` when that can't be
  // done (not Windows, a helper without strict-target-v1, no window or process, or the
  // helper's refusal), with the clipboard untouched or put back.
  async retryPasteStrict(text, options = {}) {
    return this._runClipboardOperation(
      () => this._retryPasteStrict(text, options),
      (result) => result?.restoreComplete
    );
  }

  async _retryPasteStrict(text, { targetWindow, targetPid, correlation } = {}) {
    const unavailable = (detail) => {
      debugLogger.warn(
        "Paste retry unavailable",
        { detail, ...correlationLogFields(correlation) },
        "clipboard"
      );
      return {
        pasted: false,
        reason: PASTE_TARGET_UNAVAILABLE,
        detail,
        restoreComplete: Promise.resolve(),
      };
    };
    if (process.platform !== "win32") return unavailable("platform");
    if (typeof text !== "string" || !text) return unavailable("no-text");
    if (targetWindow == null || !Number.isInteger(targetPid) || targetPid <= 0) {
      return unavailable("no-target");
    }
    const binary = this.resolveWindowsFastPasteBinary();
    const capabilities = binary ? await this._windowsFastPasteCapabilities() : null;
    if (!capabilities?.has("strict-target-v1") || !capabilities.has("await-read-v1")) {
      return unavailable("helper");
    }
    const originalClipboard = this._saveClipboard();
    return this.pasteWithFastPasteAwaitRead(binary, originalClipboard, {
      expectedClipboardText: text,
      targetWindow,
      strictTarget: { pid: targetPid },
      correlation,
    });
  }

  // Whether a paste nobody read can be retried here at all: Windows, with a helper
  // that pastes strictly into one window (strict-target-v1) through await-read.
  async supportsStrictPasteRetry() {
    if (process.platform !== "win32" || !this.resolveWindowsFastPasteBinary()) return false;
    const capabilities = await this._windowsFastPasteCapabilities();
    return !!capabilities?.has("strict-target-v1") && capabilities.has("await-read-v1");
  }

  // Copy text for a paste nobody read: queued behind the paste and its clipboard
  // restore, so the restore can't put the user's old clipboard back over it.
  async writeClipboardAfterPastes(text, webContents = null) {
    return this._runClipboardOperation(() => this.writeClipboard(text, webContents));
  }

  // The helper's `--capabilities` as a set, or null without a helper or when the probe
  // failed. Asked once; a failed probe is asked again at the next paste.
  async _windowsFastPasteCapabilities() {
    const binary = this.resolveWindowsFastPasteBinary();
    if (!binary) return null;
    if (!this._winFastPasteCapabilities) {
      const probe = this._probeWindowsFastPasteCapabilities(binary);
      this._winFastPasteCapabilities = probe;
      probe.then((capabilities) => {
        if (!capabilities && this._winFastPasteCapabilities === probe) {
          this._winFastPasteCapabilities = null;
        }
      });
    }
    return this._winFastPasteCapabilities;
  }

  _probeWindowsFastPasteCapabilities(binary) {
    return new Promise((resolve) => {
      let output = "";
      let done = false;
      const finish = (capabilities) => {
        if (done) return;
        done = true;
        clearTimeout(timeoutId);
        resolve(capabilities);
      };
      const probe = spawn(binary, ["--capabilities"], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const timeoutId = setTimeout(() => {
        killProcess(probe, "SIGKILL");
        finish(null);
      }, WINDOWS_CAPABILITIES_TIMEOUT_MS);
      probe.stdout?.on("data", (data) => {
        output += data.toString();
      });
      probe.on("error", () => finish(null));
      probe.on("close", (code) => finish(code === 0 ? new Set(output.trim().split(/\s+/)) : null));
    });
  }

  // The helper waited its whole cap for a free clipboard and pasted anyway, so the
  // target may still have found it held and missed the paste.
  _warnClipboardBusy(wait, focus, awaitRead) {
    if (!wait?.clipboardBusy) return;
    debugLogger.warn(
      "Clipboard stayed busy, pasted anyway",
      {
        clipboardWaitMs: wait.clipboardWaitMs,
        clipboardHolders: wait.clipboardHolders,
        targetExe: focus?.foregroundExe ?? null,
        awaitRead,
      },
      "clipboard"
    );
  }

  // `--await-read`: the helper takes the transcript on stdin and owns it on the
  // clipboard, kept out of clipboard history, until the target reads it. The paste
  // settles at PASTE_POSTED. A helper that stops before PASTE_INJECTING sent nothing,
  // so Electron writes the transcript and pastes another way; from PASTE_INJECTING on
  // the keystroke may have gone out and is never sent again. `restoreComplete` covers
  // the helper's exit and the restore (or its skip), so the next paste waits for both.
  // `deliveryComplete` is the helper's verdict (windowsDeliveryOutcome), settled once
  // it is done and before the restore's delay; it never rejects.
  //
  // `strictTarget` ({ pid }: a Retry): `--strict-target`, so the helper refuses rather
  // than paste anywhere but `targetWindow` owned by that process. A refusal or any
  // failure before PASTE_INJECTING sent nothing and is never handed to nircmd or
  // PowerShell: it resolves not pasted, with the user's clipboard put back.
  async pasteWithFastPasteAwaitRead(fastPastePath, originalClipboard, options = {}) {
    const text = options.expectedClipboardText;
    const session = randomUUID();
    const strictPid = options.strictTarget?.pid ?? null;
    const correlationFields = correlationLogFields(options.correlation);

    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const startTime = Date.now();
        const args = [
          ...(options.targetWindow != null
            ? ["--restore-window", String(options.targetWindow)]
            : []),
          "--await-read",
          String(WINDOWS_PASTE_READ_BUDGET_MS),
          "--session",
          session,
          ...(options.strictTarget ? ["--strict-target", "--expect-pid", String(strictPid)] : []),
        ];

        this.safeLog("⚡ Windows fast-paste starting", {
          targetWindow: options.targetWindow,
          awaitRead: true,
          strictTarget: !!options.strictTarget,
        });

        const pasteProcess = spawn(fastPastePath, args, {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        const report = {
          focus: {},
          wait: {},
          historyExcluded: null,
          injecting: false,
          posted: null,
          reader: null,
          verdict: null,
          refused: null,
        };
        let pending = "";
        let stderrData = "";
        let settled = false;
        let ended = false;
        let timedOut = false;
        let graceId = null;
        let markEnded;
        const lifecycle = new Promise((resolveLifecycle) => {
          markEnded = resolveLifecycle;
        });
        // Before the keystroke the transcript is Electron's to put back, for the fallback
        // or the user; a clipboard error must not leave the paste unsettled.
        const keepTranscript = () => {
          try {
            clipboard.writeText(text);
          } catch {}
        };

        const settlePasted = () => {
          if (settled) return;
          settled = true;
          resolve({
            method: "sendinput",
            // Where the keystroke went: the paste IPC reads the target's process from it
            // when the recording's capture didn't name one.
            focus: { ...report.focus },
            restoreComplete: lifecycle
              .then((end) =>
                this._restoreAfterWindowsPasteRead(
                  originalClipboard,
                  {
                    session,
                    text,
                    targetExe: report.focus.foregroundExe ?? null,
                    correlation: options.correlation,
                    ...end,
                  },
                  report.verdict
                )
              )
              .catch(() => {}),
            deliveryComplete: lifecycle.then(() =>
              windowsDeliveryOutcome(report, { targetEditable: options.targetEditable === true })
            ),
          });
        };

        const logSent = () => {
          // Window classes and executable names only: never a title or the text.
          debugLogger.info(
            "Paste sent",
            {
              method: "sendinput",
              targetWindow: options.targetWindow ?? null,
              ...report.focus,
              windowClass: report.posted.windowClass,
              keys: report.posted.keys,
              restoreClipboard: true,
              awaitRead: true,
              historyExcluded: report.historyExcluded,
              ...(typeof options.targetEditable === "boolean"
                ? { targetEditable: options.targetEditable }
                : {}),
              ...report.wait,
              ...(options.strictTarget ? { strictTarget: true } : {}),
              ...correlationFields,
              elapsedMs: Date.now() - startTime,
            },
            "clipboard"
          );
          this._warnClipboardBusy(report.wait, report.focus, true);
        };

        const handleLine = (line) => {
          const event = parseWindowsPasteLine(line);
          if (event?.type === "focus") report.focus = event.focus;
          else if (event?.type === "wait") report.wait = event.wait;
          else if (event?.type === "markers") report.historyExcluded = event.historyExcluded;
          else if (event?.type === "injecting") report.injecting = true;
          else if (event?.type === "refused") report.refused = event.reason;
          else if (event?.type === "reader" && !report.reader) report.reader = event.reader;
          else if (event?.type === "posted" && !report.posted) {
            report.injecting = true;
            report.posted = event;
            logSent();
            settlePasted();
          } else if (event?.type === "verdict" && !report.verdict) {
            report.verdict = { ...event.verdict, ...(report.reader || {}) };
          }
        };

        // Decides once, with every line the helper printed: `exited` is false only when
        // a killed helper never reported its exit.
        const end = (code, exited) => {
          if (ended) return;
          ended = true;
          clearTimeout(timeoutId);
          clearTimeout(graceId);
          if (pending) handleLine(pending);
          pending = "";
          const details = {
            code,
            timedOut,
            elapsedMs: Date.now() - startTime,
            ...report.focus,
            ...report.wait,
            ...correlationFields,
          };

          if (!report.injecting && exited && options.strictTarget) {
            // A Retry goes to its window or nowhere: nothing was sent, and the user's
            // clipboard comes back if the helper had put the transcript on it.
            settled = true;
            debugLogger.warn(
              "Paste retry not sent",
              { ...details, refused: report.refused },
              "clipboard"
            );
            resolve({
              method: "sendinput",
              pasted: false,
              reason: report.refused ? PASTE_TARGET_UNAVAILABLE : PASTE_NOT_SENT,
              ...(report.refused ? { detail: report.refused } : {}),
              restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                delayMs: 0,
                expectedSession: session,
                sessionFormat: WINDOWS_PASTE_SESSION_FORMAT,
                expectedText: text,
              }).catch(() => {}),
            });
            return;
          }
          if (!report.injecting && exited) {
            settled = true;
            this.safeLog("❌ Windows fast-paste failed before pasting, falling back", {
              ...details,
              stderr: stderrData.trim(),
            });
            debugLogger.warn(
              "Windows fast-paste failed before pasting, falling back",
              details,
              "clipboard"
            );
            keepTranscript();
            this.pasteWithNircmdOrPowerShell(originalClipboard, options).then(resolve, reject);
            return;
          }
          if (!report.injecting) {
            // Its PASTE_INJECTING may never have reached the pipe: pasting again could
            // paste twice, so the paste is unconfirmed and never sent again. The
            // transcript stays on the clipboard rather than a late keystroke pasting the
            // user's own.
            settled = true;
            debugLogger.warn(
              "Windows fast-paste did not exit after its timeout",
              details,
              "clipboard"
            );
            keepTranscript();
            resolve({
              method: "sendinput",
              focus: { ...report.focus },
              restoreComplete: Promise.resolve(),
              deliveryComplete: Promise.resolve(
                windowsDeliveryOutcome(report, {
                  targetEditable: options.targetEditable === true,
                })
              ),
            });
            return;
          }
          if (!report.posted) {
            debugLogger.warn("Windows fast-paste stopped while pasting", details, "clipboard");
          }
          settlePasted();
          markEnded({ exited });
        };

        pasteProcess.stdout.setEncoding?.("utf8");
        pasteProcess.stdout.on("data", (data) => {
          pending += data;
          const lines = pending.split("\n");
          pending = lines.pop();
          for (const line of lines) handleLine(line);
        });

        pasteProcess.stderr.on("data", (data) => {
          stderrData += data.toString();
        });

        pasteProcess.on("close", (code) => end(code, true));

        // Once the helper runs, its exit decides; a failed start never gets one that counts.
        pasteProcess.on("error", (error) => {
          if (pasteProcess.pid !== undefined) return;
          stderrData += error.code || error.message;
          end(null, true);
        });

        const timeoutId = setTimeout(() => {
          timedOut = true;
          killProcess(pasteProcess, "SIGKILL");
          graceId = setTimeout(() => end(null, false), WINDOWS_PASTE_KILL_GRACE_MS);
        }, WINDOWS_PASTE_READ_BUDGET_MS + WINDOWS_AWAIT_READ_MARGIN_MS);

        // A helper that failed before reading its input closes the pipe.
        pasteProcess.stdin?.on("error", () => {});
        pasteProcess.stdin?.end(text);
      }, PASTE_DELAYS.win32_fast);
    });
  }

  // After the helper is done. `PASTE_READ <ms>`: shortly after the first read, never
  // sooner than the plain delay after Ctrl+V. Nothing read: the helper rendered the
  // transcript (Electron writes it when the helper couldn't) and the user's clipboard
  // comes back at once. Replaced: the new copy stays. No verdict: the plain delay, with
  // the transcript written again if the clipboard still holds the session, since a
  // helper that died may have left an empty promise. The text check runs only once the
  // helper has exited, when reading the text can no longer count as the read.
  _restoreAfterWindowsPasteRead(
    originalClipboard,
    { session, text, targetExe, exited, correlation },
    verdict
  ) {
    const correlationFields = correlationLogFields(correlation);
    if (verdict?.verdict === "replaced") {
      debugLogger.debug(
        "Paste replaced",
        { targetExe, holders: verdict.holders, ...correlationFields },
        "clipboard"
      );
      return Promise.resolve();
    }

    const holdsSession = () => this._holdsPasteSession(session, WINDOWS_PASTE_SESSION_FORMAT);
    let delayMs = RESTORE_DELAYS.win32_fast;
    if (verdict?.verdict === "read") {
      debugLogger.debug(
        "Paste read",
        {
          readMs: verdict.readMs,
          readerExe: verdict.readerExe,
          readerIs: verdict.readerIs,
          holders: verdict.holders,
          ...(Number.isFinite(verdict.readerPid) ? { readerPid: verdict.readerPid } : {}),
          ...(Number.isFinite(verdict.readerSession)
            ? { readerSession: verdict.readerSession }
            : {}),
          ...(Number.isFinite(verdict.readerParentPid)
            ? { readerParentPid: verdict.readerParentPid }
            : {}),
          ...(Number.isFinite(verdict.readerParentSession)
            ? { readerParentSession: verdict.readerParentSession }
            : {}),
          ...(Number.isFinite(verdict.targetPid) ? { targetPid: verdict.targetPid } : {}),
          ...(Number.isFinite(verdict.targetSession)
            ? { targetSession: verdict.targetSession }
            : {}),
          ...(Number.isFinite(verdict.targetParentPid)
            ? { targetParentPid: verdict.targetParentPid }
            : {}),
          ...(Number.isFinite(verdict.targetParentSession)
            ? { targetParentSession: verdict.targetParentSession }
            : {}),
          targetExe,
          ...correlationFields,
        },
        "clipboard"
      );
      delayMs = Math.max(
        RESTORE_DELAYS.win32_after_read,
        RESTORE_DELAYS.win32_fast - verdict.readMs
      );
    } else if (verdict?.verdict === "not-read") {
      debugLogger.warn(
        "Paste not read",
        {
          targetExe,
          holders: verdict.holders,
          budgetMs: WINDOWS_PASTE_READ_BUDGET_MS,
          rendered: verdict.rendered,
          ...correlationFields,
        },
        "clipboard"
      );
      if (!verdict.rendered && holdsSession()) clipboard.writeText(text);
      delayMs = 0;
    } else if (exited && holdsSession()) {
      clipboard.writeText(text);
    }

    debugLogger.debug("Clipboard restore scheduled", { restoreDelayMs: delayMs }, "clipboard");
    return this._restoreClipboardAfterDelay(originalClipboard, {
      delayMs,
      expectedSession: session,
      sessionFormat: WINDOWS_PASTE_SESSION_FORMAT,
      ...(exited ? { expectedText: text } : {}),
    });
  }

  // Plain paste: Electron already wrote the transcript. A helper that announces
  // PASTE_INJECTING (`announcesInjecting`: its --capabilities has clipboard-wait-v1) is
  // replaced by nircmd/PowerShell only when it stopped before that line; after it the
  // keystroke may have gone out, so a failure or timeout rejects with
  // `pasteMayHavePosted` rather than pasting twice. Its watchdog covers the helper's
  // wait for a free clipboard, and a killed helper's exit is awaited so every line it
  // printed counts. An older helper still falls back on any failure. Close, error and
  // timeout all end in one decision, made once.
  async pasteWithFastPaste(fastPastePath, originalClipboard, options = {}) {
    const announcesInjecting = options.announcesInjecting === true;
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const startTime = Date.now();

        // Restore the window captured at record start (#859) so the paste lands
        // where the user was dictating even if focus drifted during
        // transcription. The hex handle comes from --detect-only's TARGET line
        // via selectionManager. An older cached binary ignores the unknown flag
        // and pastes into the current foreground — the pre-fix behavior.
        const args =
          options.targetWindow != null ? ["--restore-window", String(options.targetWindow)] : [];

        this.safeLog("⚡ Windows fast-paste starting", { targetWindow: options.targetWindow });

        const pasteProcess = spawn(fastPastePath, args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });

        let stdoutData = "";
        let stderrData = "";
        let ended = false;
        let timedOut = false;
        let graceId = null;

        pasteProcess.stdout.setEncoding?.("utf8");
        pasteProcess.stdout.on("data", (data) => {
          stdoutData += data;
        });

        pasteProcess.stderr.on("data", (data) => {
          stderrData += data.toString();
        });

        const fallBack = () =>
          this.pasteWithNircmdOrPowerShell(originalClipboard, options).then(resolve).catch(reject);

        // `exited` is false when the helper was given up on without its exit (a killed
        // one that never exited, or an older one at its timeout).
        const end = (code, { error = null, exited = true } = {}) => {
          if (ended) return;
          ended = true;
          clearTimeout(timeoutId);
          clearTimeout(graceId);

          const elapsed = Date.now() - startTime;
          const output = stdoutData.trim();
          const events = output.split("\n").map(parseWindowsPasteLine);
          const injecting = events.some((event) => event?.type === "injecting");
          const ok = events.find((event) => event?.type === "ok");
          const focus = parseFastPasteFocus(output);
          const clipboardWait = parseClipboardWait(output);

          if (code === 0 && exited) {
            this.safeLog("✅ Windows fast-paste success", {
              elapsedMs: elapsed,
              output,
            });
            // Window classes and executable names only: never a title or the text.
            debugLogger.info(
              "Paste sent",
              {
                method: "sendinput",
                targetWindow: options.targetWindow ?? null,
                ...focus,
                windowClass: ok?.windowClass ?? null,
                keys: ok?.keys ?? null,
                restoreClipboard: originalClipboard != null,
                awaitRead: false,
                historyExcluded: false,
                ...clipboardWait,
                ...correlationLogFields(options.correlation),
                elapsedMs: elapsed,
              },
              "clipboard"
            );
            this._warnClipboardBusy(clipboardWait, focus, false);
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: RESTORE_DELAYS.win32_nircmd,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
            return;
          }

          const details = { code, timedOut, elapsedMs: elapsed, ...focus, ...clipboardWait };
          // The keystroke may have gone out, or its PASTE_INJECTING may never have
          // reached the pipe: either way, pasting again could paste twice.
          if (announcesInjecting && (injecting || !exited)) {
            debugLogger.warn(
              injecting
                ? "Windows fast-paste stopped after sending the keystroke, not pasting again"
                : "Windows fast-paste did not exit after its timeout, not pasting again",
              details,
              "clipboard"
            );
            reject(
              Object.assign(
                new Error(
                  "Paste may already have gone out, so it was not sent again. Text is copied to clipboard - please paste manually with Ctrl+V."
                ),
                { pasteMayHavePosted: true }
              )
            );
            return;
          }

          if (error) {
            this.safeLog("❌ Windows fast-paste error, falling back to nircmd/PowerShell", {
              elapsedMs: elapsed,
              error: error.message,
            });
            debugLogger.warn(
              "Windows fast-paste could not start, falling back",
              { error: error.code || error.message },
              "clipboard"
            );
          } else if (timedOut) {
            this.safeLog("⏱️ Windows fast-paste timeout, falling back to nircmd/PowerShell");
            debugLogger.warn("Windows fast-paste timed out, falling back", details, "clipboard");
          } else {
            this.safeLog(
              `❌ Windows fast-paste failed (code ${code}), falling back to nircmd/PowerShell`,
              { elapsedMs: elapsed, stderr: stderrData.trim() }
            );
            debugLogger.warn(
              "Windows fast-paste failed, falling back",
              { code, elapsedMs: elapsed, ...focus },
              "clipboard"
            );
          }
          fallBack();
        };

        pasteProcess.on("close", (code) => end(code));

        // A failed start emits error, then close; once the helper runs, its exit decides.
        pasteProcess.on("error", (error) => {
          if (pasteProcess.pid !== undefined) return;
          end(null, { error });
        });

        const timeoutId = setTimeout(
          () => {
            timedOut = true;
            killProcess(pasteProcess, "SIGKILL");
            if (announcesInjecting) {
              graceId = setTimeout(() => end(null, { exited: false }), WINDOWS_PASTE_KILL_GRACE_MS);
            } else {
              end(null, { exited: false });
            }
          },
          announcesInjecting ? WINDOWS_PLAIN_PASTE_TIMEOUT_MS : WINDOWS_LEGACY_PASTE_TIMEOUT_MS
        );
      }, PASTE_DELAYS.win32_fast);
    });
  }

  async pasteWithNircmdOrPowerShell(originalClipboard, options = {}) {
    const nircmdPath = this.getNircmdPath();
    if (nircmdPath) {
      return this.pasteWithNircmd(nircmdPath, originalClipboard, options);
    }
    return this.pasteWithPowerShell(originalClipboard, options);
  }

  async pasteWithNircmd(nircmdPath, originalClipboard, options = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay = PASTE_DELAYS.win32_nircmd;
      const restoreDelay = RESTORE_DELAYS.win32_nircmd;

      setTimeout(() => {
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog(`⚡ nircmd paste starting (delay: ${pasteDelay}ms)`);

        const pasteProcess = spawn(nircmdPath, ["sendkeypress", "ctrl+v"], {
          windowsHide: true,
        });

        let errorOutput = "";

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;

          if (code === 0) {
            this.safeLog(`✅ nircmd paste success`, {
              elapsedMs: elapsed,
              restoreDelayMs: restoreDelay,
            });
            debugLogger.info(
              "Paste sent",
              { method: "nircmd", restoreClipboard: originalClipboard != null, elapsedMs: elapsed },
              "clipboard"
            );
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: restoreDelay,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else {
            this.safeLog(`❌ nircmd failed (code ${code}), falling back to PowerShell`, {
              elapsedMs: elapsed,
              stderr: errorOutput,
            });
            this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          const elapsed = Date.now() - startTime;
          this.safeLog(`❌ nircmd error, falling back to PowerShell`, {
            elapsedMs: elapsed,
            error: error.message,
          });
          this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          const elapsed = Date.now() - startTime;
          this.safeLog(`⏱️ nircmd timeout, falling back to PowerShell`, { elapsedMs: elapsed });
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
        }, 2000);
      }, pasteDelay);
    });
  }

  async pasteWithPowerShell(originalClipboard, options = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay = PASTE_DELAYS.win32_pwsh;
      const restoreDelay = RESTORE_DELAYS.win32_pwsh;

      setTimeout(() => {
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog(`🪟 PowerShell paste starting (delay: ${pasteDelay}ms)`);

        const pasteProcess = spawn(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms');[System.Windows.Forms.SendKeys]::SendWait('^v')",
          ],
          { windowsHide: true }
        );

        let errorOutput = "";

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;

          if (code === 0) {
            this.safeLog(`✅ PowerShell paste success`, {
              elapsedMs: elapsed,
              restoreDelayMs: restoreDelay,
            });
            debugLogger.info(
              "Paste sent",
              {
                method: "powershell",
                restoreClipboard: originalClipboard != null,
                elapsedMs: elapsed,
              },
              "clipboard"
            );
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: restoreDelay,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else {
            this.safeLog(`❌ PowerShell paste failed`, {
              code,
              elapsedMs: elapsed,
              stderr: errorOutput,
            });
            reject(
              new Error(
                `Windows paste failed with code ${code}. Text is copied to clipboard - please paste manually with Ctrl+V.`
              )
            );
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          const elapsed = Date.now() - startTime;
          this.safeLog(`❌ PowerShell paste error`, {
            elapsedMs: elapsed,
            error: error.message,
          });
          reject(
            new Error(
              `Windows paste failed: ${error.message}. Text is copied to clipboard - please paste manually with Ctrl+V.`
            )
          );
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          const elapsed = Date.now() - startTime;
          this.safeLog(`⏱️ PowerShell paste timeout`, { elapsedMs: elapsed });
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          reject(
            new Error(
              "Paste operation timed out. Text is copied to clipboard - please paste manually with Ctrl+V."
            )
          );
        }, 5000);
      }, pasteDelay);
    });
  }

  async pasteLinux(originalClipboard, options = {}) {
    const { isWayland, xwaylandAvailable, isGnome, isKde, isWlroots, isHyprland, isCosmic } =
      getLinuxSessionInfo();
    const webContents = options.webContents;
    const originalPrimary = options.originalPrimary ?? null;
    const expectedText = options.expectedClipboardText;
    const xdotoolExists = this.commandExists("xdotool");
    const wtypeExists = this.commandExists("wtype");
    const ydotoolExists = this.commandExists("ydotool");
    const ydotoolDaemonRunning = ydotoolExists && this._isYdotoolDaemonRunning();
    const linuxFastPaste = this.resolveLinuxFastPasteBinary();

    debugLogger.debug(
      "Linux paste environment",
      {
        isWayland,
        xwaylandAvailable,
        isGnome,
        isKde,
        isWlroots,
        linuxFastPaste: !!linuxFastPaste,
        canAccessUinput: this._canAccessUinput(),
        xdotoolExists,
        wtypeExists,
        ydotoolExists,
        ydotoolDaemonRunning,
        display: process.env.DISPLAY,
        waylandDisplay: process.env.WAYLAND_DISPLAY,
        xdgSessionType: process.env.XDG_SESSION_TYPE,
        xdgCurrentDesktop: process.env.XDG_CURRENT_DESKTOP,
      },
      "clipboard"
    );

    const restoreClipboard = () => {
      const delay = isKde && isWayland ? RESTORE_DELAYS.linux_kde_wayland : RESTORE_DELAYS.linux;
      if (originalClipboard != null) {
        return this._restoreClipboardAfterDelay(originalClipboard, {
          delayMs: delay,
          expectedText,
          restore: () => {
            if (isWayland && originalClipboard.type === "text") {
              this._writeClipboardWayland(originalClipboard.data, webContents);
            } else {
              this._restoreClipboard(originalClipboard);
            }
            if (originalPrimary != null) {
              this._writePrimarySelection(originalPrimary);
            }
          },
        });
      }
      if (originalPrimary != null) {
        return this._restoreClipboardAfterDelay(
          { type: "text", data: "" },
          {
            delayMs: delay,
            expectedText,
            restore: () => this._writePrimarySelection(originalPrimary),
          }
        );
      }
      return Promise.resolve();
    };

    // Pre-detect the target window BEFORE our window takes focus or blurs,
    // so the fast-paste binary and fallback tools know where to send keystrokes.
    // COSMIC's XWayland keeps naming the last X11 window while a native Wayland
    // window has focus, so xdotool would name the wrong target there.
    const xdotoolSeesTarget = xdotoolExists && !(isWayland && (!xwaylandAvailable || isCosmic));
    const preDetectTargetWindow = () => {
      if (!xdotoolSeesTarget) return null;
      try {
        const result = spawnSync("xdotool", ["getactivewindow"]);
        return result.status === 0 ? result.stdout.toString().trim() || null : null;
      } catch {
        return null;
      }
    };

    const preDetectWindowClass = (windowId) => {
      if (!xdotoolSeesTarget) return null;
      try {
        const args = windowId
          ? ["getwindowclassname", windowId]
          : ["getactivewindow", "getwindowclassname"];
        const result = spawnSync("xdotool", args);
        return result.status === 0 ? result.stdout.toString().toLowerCase().trim() || null : null;
      } catch {
        return null;
      }
    };

    // Some terminals (notably Konsole on X11) intermittently report no WM_CLASS via
    // xdotool, leaving WM_CLASS detection blind. Fall back to the owning process
    // name from /proc/<pid>/comm so terminal-aware paste keys still get chosen.
    const preDetectWindowPid = (windowId) => {
      if (!xdotoolSeesTarget) return null;
      try {
        const args = windowId ? ["getwindowpid", windowId] : ["getactivewindow", "getwindowpid"];
        const result = spawnSync("xdotool", args, { timeout: 1000 });
        if (result.status !== 0) return null;
        const pid = parseInt(result.stdout.toString().trim(), 10);
        return Number.isFinite(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    };

    const preDetectWindowComm = (pid) => {
      if (!pid) return null;
      try {
        return fs.readFileSync(`/proc/${pid}/comm`, "utf8").toLowerCase().trim() || null;
      } catch {
        return null;
      }
    };

    // Electron apps bundle their runtime next to the executable (resources/app.asar
    // or resources/app). Resolving the window PID to its exe via /proc spots them
    // independent of window class, so this works on KDE and X11, not just on the
    // blind-Wayland case where no class is reported at all.
    const preDetectIsElectron = (pid) => {
      if (!pid) return false;
      try {
        const dir = path.dirname(fs.readlinkSync(`/proc/${pid}/exe`));
        return (
          fs.existsSync(path.join(dir, "resources", "app.asar")) ||
          fs.existsSync(path.join(dir, "resources", "app"))
        );
      } catch {
        return false;
      }
    };

    // Every tool below injects a chord, so wait here once for held modifiers. The
    // text is already on the clipboard; returning before a restore is scheduled
    // keeps it there for a manual paste. The wait comes before target detection:
    // focus can move while a key is held, and the chord must suit the window the
    // paste will actually reach.
    if ((await this._awaitModifierRelease()).state === "held") {
      this.safeLog("⌨️ Modifier keys still held, leaving the text on the clipboard");
      return { pasted: false, reason: "modifiers-held", restoreComplete: Promise.resolve() };
    }

    const targetWindowId = preDetectTargetWindow();
    let detectedWindowClass = preDetectWindowClass(targetWindowId);

    if (!detectedWindowClass && isKde) {
      detectedWindowClass = this._detectKdeWindowClass();
      if (detectedWindowClass) {
        debugLogger.debug("KDE window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    if (!detectedWindowClass && isHyprland) {
      detectedWindowClass = this._detectHyprlandWindowClass();
      if (detectedWindowClass) {
        debugLogger.debug("Hyprland window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    if (!detectedWindowClass && isCosmic) {
      detectedWindowClass = await getCosmicActiveAppId();
      if (detectedWindowClass) {
        debugLogger.debug("COSMIC window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    const detectedWindowPid = preDetectWindowPid(targetWindowId);
    const detectedWindowComm = preDetectWindowComm(detectedWindowPid);
    const detectedIsElectron = preDetectIsElectron(detectedWindowPid);
    if (detectedIsElectron) {
      this.safeLog("🪟 Electron window detected, using Shift+Insert paste", {
        pid: detectedWindowPid,
        windowClass: detectedWindowClass,
      });
    }
    const windowSignals = [detectedWindowClass, detectedWindowComm].filter(Boolean);
    const detectedIsVSCode = windowSignals.some((signal) =>
      LINUX_VSCODE_CLASSES.has(signal.trim().toLowerCase())
    );
    const signalsMatch = (needle) => windowSignals.some((signal) => signal.includes(needle));
    const detectedIsKonsole = signalsMatch("konsole");
    const isTerminalTarget = windowSignals.some((signal) =>
      this.isLinuxTerminalWindowClass(signal)
    );

    // Shift+Insert is the universal Linux paste shortcut — works in terminals and
    // GUI apps, and (unlike Ctrl+V) is not intercepted by TUI agents like Codex,
    // Claude Code, or OpenCode as "paste image". Use it whenever the target window
    // can't be classified, or for Konsole which silently drops simulated Ctrl+Shift+V.
    // Electron apps (VS Code, Cursor) host TUI terminals too, so route them to
    // Shift+Insert on any desktop environment, even when their class is detected.
    // COSMIC names the focused app but not its process, so Electron apps look like any
    // other window there: only a known terminal leaves Shift+Insert.
    const useShiftInsert =
      // Match Omarchy's universal terminal paste, including Codex and Claude.
      windowSignals.some(isOmarchyTerminalSignature) ||
      detectedIsKonsole ||
      detectedIsElectron ||
      detectedIsVSCode ||
      (isWayland && (windowSignals.length === 0 || (isCosmic && !isTerminalTarget)));
    const hyprlandShortcut = useShiftInsert
      ? { modifiers: "SHIFT", key: "Insert" }
      : isTerminalTarget
        ? { modifiers: "CTRL SHIFT", key: "V" }
        : { modifiers: "CTRL", key: "V" };
    const wtypeArgs = useShiftInsert
      ? ["-M", "shift", "-k", "Insert", "-m", "shift"]
      : isTerminalTarget
        ? ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"]
        : ["-M", "ctrl", "-k", "v", "-m", "ctrl"];

    // ydotool 0.1.x (Ubuntu 24.04) uses key names; 1.0.x uses raw keycodes.
    // Wayland's physical fallback is always Shift+Insert to avoid KEY_V's layout-sensitive position.
    const buildYdotoolArgs = () => {
      const legacyYdotool = this._isYdotoolLegacy();
      if (isWayland || useShiftInsert) {
        return legacyYdotool ? ["key", "shift+Insert"] : ["key", "42:1", "110:1", "110:0", "42:0"];
      }
      if (isTerminalTarget) {
        return legacyYdotool
          ? ["key", "ctrl+shift+v"]
          : ["key", "29:1", "42:1", "47:1", "47:0", "42:0", "29:0"];
      }
      return legacyYdotool ? ["key", "ctrl+v"] : ["key", "29:1", "47:1", "47:0", "29:0"];
    };
    let ydotoolAttempted = false;

    // Konsole on X11 silently drops simulated Ctrl+Shift+V via XTest (a long-standing
    // focus/grab quirk), and the native fast-paste binary uses XTest. Route Konsole+X11
    // through the xdotool fallback instead, which sends shift+Insert with
    // windowactivate --sync and reliably reaches the target window.
    const skipFastPasteForKonsole = detectedIsKonsole && !isWayland;

    const appendModeFlag = (args) => {
      if (useShiftInsert) args.push("--shift-insert");
      else if (isTerminalTarget) args.push("--terminal");
    };

    // cosmic-comp has the virtual keyboard too, and wtype is the only way to give a
    // terminal there its Ctrl+Shift+V: the uinput fallback below is always Shift+Insert.
    if (isWayland && wtypeExists && (isWlroots || (isCosmic && isTerminalTarget))) {
      try {
        await this._runLinuxPasteCommand("wtype", wtypeArgs, "wtype");
        this.safeLog("✅ Paste successful using wtype");
        return { method: "wtype", restoreComplete: restoreClipboard() };
      } catch (error) {
        debugLogger.warn(
          "wtype paste failed, falling back",
          { error: error?.message },
          "clipboard"
        );
      }
    }

    // sendshortcut resolves keys through the compositor's keymap, so it is
    // layout-independent — but it has a known stuck-modifier bug (synthetic
    // modifiers stay latched in XKB: hyprwm/Hyprland#14099, unresolved as of
    // 0.56). wtype above is equally layout-independent and unaffected, so
    // sendshortcut is only the zero-dependency fallback. The explicit
    // "activewindow" target is the community-reported mitigation for #14099.
    if (isWayland && isHyprland && this.commandExists("hyprctl")) {
      const currentDispatcher = `hl.dsp.send_shortcut({ mods = "${hyprlandShortcut.modifiers}", key = "${hyprlandShortcut.key}", window = "activewindow" })`;
      const legacyDispatcher = `${hyprlandShortcut.modifiers}, ${hyprlandShortcut.key}, activewindow`;
      const dispatchers = [
        { args: ["dispatch", currentDispatcher], label: "hyprctl send_shortcut" },
        {
          args: ["dispatch", "sendshortcut", legacyDispatcher],
          label: "hyprctl legacy sendshortcut",
        },
      ];
      let lastDispatcherError;

      for (const dispatcher of dispatchers) {
        try {
          await this._runLinuxPasteCommand("hyprctl", dispatcher.args, dispatcher.label, {
            expectedOutput: "ok",
          });
          this.safeLog("✅ Paste shortcut dispatched by Hyprland", {
            dispatcher: dispatcher.label,
            shortcut: dispatcher.args.at(-1),
          });
          return { method: "hyprland-sendshortcut", restoreComplete: restoreClipboard() };
        } catch (error) {
          lastDispatcherError = error;
          debugLogger.debug(
            "Hyprland dispatcher failed",
            { dispatcher: dispatcher.label, error: error?.message },
            "clipboard"
          );
        }
      }

      debugLogger.warn(
        "Hyprland symbolic paste failed, falling back",
        { error: lastDispatcherError?.message },
        "clipboard"
      );
    }

    if (linuxFastPaste && !skipFastPasteForKonsole) {
      const spawnFastPaste = (args, label) =>
        this._runLinuxPasteCommand(linuxFastPaste, args, `linux-fast-paste ${label}`);

      if (isWayland) {
        const tryUinputPaste = async () => {
          if (this.uinputTimedOut) {
            throw new Error("uinput timed out earlier this session, skipping");
          }
          // Setup may have changed permissions since the cached diagnostics probe.
          if (!this._canAccessUinput({ refresh: true })) {
            throw new Error("/dev/uinput is not writable, skipping uinput");
          }
          const args = ["--uinput", "--shift-insert"];
          try {
            await spawnFastPaste(args, "uinput");
          } catch (error) {
            // A timeout means uinput hangs in this environment (unlike a fast
            // error, which can be transient) — don't re-pay 2s on every paste.
            if (error?.message?.endsWith(" timed out")) {
              this.uinputTimedOut = true;
            }
            throw error;
          }
          this.safeLog("✅ Paste injection dispatched using native linux-fast-paste (uinput)");
          debugLogger.info(
            "Paste injection dispatched",
            { tool: "linux-fast-paste", method: "uinput", detectedWindowClass },
            "clipboard"
          );
          return { restoreComplete: restoreClipboard() };
        };

        const tryPortalPaste = async () => {
          try {
            await this._runPortalPaste(linuxFastPaste, {
              // KWin resolves portal keysyms in the active layout only: on a
              // non-Latin layout there is no XK_v, so Ctrl+V arrives as Ctrl alone
              // while the helper still exits 0 (#2055). Insert is in every layout,
              // but Warp binds paste to Ctrl+Shift+V only.
              shiftInsert: useShiftInsert || (isKde && !signalsMatch("warp")),
              terminal: isTerminalTarget,
            });
            this.safeLog("✅ Paste successful using linux-fast-paste --portal (RemoteDesktop)");
            return { restoreComplete: restoreClipboard() };
          } catch (portalError) {
            if (portalError?.message === "portal-denied") {
              this.portalDenied = true;
            } else if (
              portalError?.message === "portal support not compiled in" ||
              portalError?.message === "portal symbolic keyboard input unavailable"
            ) {
              this.portalUnavailable = true;
            } else {
              // Timeout or service error: the session stays broken until app
              // restart, so skip the portal from now on (#1614).
              this.portalFailed = true;
            }
            debugLogger.warn(
              "linux-fast-paste --portal failed, falling back",
              { error: portalError?.message },
              "clipboard"
            );
            return false;
          }
        };

        // KDE with XWayland: portal first because clipboard and input are both
        // on X11; uinput causes clipboard desync (X11 clipboard vs Wayland input).
        if (isKde && !this.portalDenied && !this.portalUnavailable && !this.portalFailed) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
        }

        // GNOME: only lead with the portal when a saved token lets it run
        // silently — a tokenless portal can stall 10s+ on a permission dialog
        // (issue #494), so first-time pastes try uinput and only fall back to
        // the portal (and its dialog) when uinput is unavailable.
        const shouldPreferGnomePortal =
          isGnome &&
          !this.portalDenied &&
          !this.portalUnavailable &&
          !this.portalFailed &&
          !this.portalTokenPasteFailed &&
          !!this._readPortalToken();
        if (shouldPreferGnomePortal) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
          this.portalTokenPasteFailed = true;
        }

        // GNOME/KDE: a running ydotoold already owns a persistent uinput device, so
        // paste through it instead of the throwaway device the binary creates per
        // paste. On GNOME, Mutter can take 150–500 ms to pick up a hotplugged device, but the
        // binary destroys its device ~100 ms after creation and exits 0 regardless,
        // so the keystrokes are dropped and the fallbacks never run (#956).
        if ((isGnome || isKde) && ydotoolDaemonRunning) {
          ydotoolAttempted = true;
          try {
            await this._runLinuxPasteCommand("ydotool", buildYdotoolArgs(), "ydotool");
            this.safeLog("✅ Paste successful using ydotool");
            debugLogger.info("Paste successful", { tool: "ydotool" }, "clipboard");
            return { method: "ydotool", restoreComplete: restoreClipboard() };
          } catch (error) {
            debugLogger.warn(
              "ydotool paste failed, trying uinput",
              { error: error?.message },
              "clipboard"
            );
          }
        }

        try {
          const uinputPaste = await tryUinputPaste();
          return { method: "uinput", ...uinputPaste };
        } catch (uinputError) {
          debugLogger.warn("uinput paste failed", { error: uinputError?.message }, "clipboard");
        }

        if (
          isGnome &&
          !shouldPreferGnomePortal &&
          !this.portalDenied &&
          !this.portalUnavailable &&
          !this.portalFailed
        ) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
        }

        // XTest/XWayland fallback: works for XWayland apps on any Wayland compositor
        if (xwaylandAvailable && !this.xtestTimedOut) {
          const xtestArgs = [];
          if (targetWindowId) xtestArgs.push("--window", targetWindowId);
          appendModeFlag(xtestArgs);

          try {
            await spawnFastPaste(xtestArgs, "XTest/XWayland fallback");
            this.safeLog("✅ Paste successful using native linux-fast-paste (XTest/XWayland)");
            debugLogger.info(
              "Paste successful",
              { tool: "linux-fast-paste", method: "xtest-xwayland" },
              "clipboard"
            );
            return {
              method: "xtest-xwayland",
              restoreComplete: restoreClipboard(),
            };
          } catch (xtestError) {
            if (xtestError?.message?.endsWith(" timed out")) {
              this.xtestTimedOut = true;
            }
            debugLogger.warn(
              "XTest/XWayland fallback also failed",
              { error: xtestError?.message },
              "clipboard"
            );
          }
        }

        this.safeLog("⚠️ Native linux-fast-paste failed, falling back to system tools");
      } else {
        const xtestArgs = [];
        if (targetWindowId) xtestArgs.push("--window", targetWindowId);
        appendModeFlag(xtestArgs);

        try {
          await spawnFastPaste(xtestArgs, "XTest");
          this.safeLog("✅ Paste successful using native linux-fast-paste (XTest)");
          debugLogger.info(
            "Paste successful",
            { tool: "linux-fast-paste", method: "xtest" },
            "clipboard"
          );
          return {
            method: "xtest",
            restoreComplete: restoreClipboard(),
          };
        } catch (error) {
          this.safeLog(
            `⚠️ Native linux-fast-paste failed: ${error?.message || error}, falling back to system tools`
          );
          debugLogger.warn(
            "Native linux-fast-paste failed, falling back",
            { error: error?.message },
            "clipboard"
          );
        }
      }
    }

    if (isTerminalTarget) {
      this.safeLog(`🖥️ Terminal detected: ${windowSignals.join(" | ")}`);
    }
    const pasteKeys = useShiftInsert
      ? "shift+Insert"
      : isTerminalTarget
        ? "ctrl+shift+v"
        : "ctrl+v";

    const canUseYdotool = ydotoolDaemonRunning;
    const canUseXdotool = isWayland ? xwaylandAvailable && xdotoolExists : xdotoolExists;

    // windowactivate ensures the target window (not ours) receives the keystroke
    const xdotoolArgs = targetWindowId
      ? ["windowactivate", "--sync", targetWindowId, "key", pasteKeys]
      : ["key", pasteKeys];

    if (targetWindowId) {
      this.safeLog(
        `🎯 Targeting window ID ${targetWindowId} for paste (signals: ${windowSignals.join(" | ") || "none"})`
      );
    }

    const xdotoolEntry = canUseXdotool ? [{ cmd: "xdotool", args: xdotoolArgs }] : [];
    const ydotoolEntry =
      canUseYdotool && !ydotoolAttempted ? [{ cmd: "ydotool", args: buildYdotoolArgs() }] : [];

    // Compositor-aware priority ordering. X11 and wlroots (where wtype already
    // ran): xdotool first — native on X11, no daemon needed. GNOME, KDE, or
    // unknown Wayland: ydotool (uinput) first because it reaches every window,
    // while xdotool exits 0 even when the focused window is native Wayland and
    // never receives the keystroke; its Wayland args are layout-safe Shift+Insert.
    const candidates =
      !isWayland || isWlroots
        ? [...xdotoolEntry, ...ydotoolEntry]
        : [...ydotoolEntry, ...xdotoolEntry];

    const available = candidates.filter((c) => this.commandExists(c.cmd));

    debugLogger.debug(
      "Available paste tools",
      {
        candidateTools: candidates.map((c) => c.cmd),
        availableTools: available.map((c) => c.cmd),
        targetWindowId,
        detectedWindowClass,
        detectedWindowComm,
        inTerminal: isTerminalTarget,
        useShiftInsert,
        pasteKeys,
      },
      "clipboard"
    );

    const pasteWith = (tool) =>
      new Promise((resolve, reject) => {
        const delay = isWayland ? 0 : PASTE_DELAYS.linux;
        // `xdotool type` carries the text as its last argument.
        const loggedArgs = tool.logArgs ?? tool.args;

        setTimeout(() => {
          debugLogger.debug(
            "Attempting paste",
            {
              cmd: tool.cmd,
              args: loggedArgs,
              delay,
              isWayland,
            },
            "clipboard"
          );

          const proc = spawn(tool.cmd, tool.args);
          let stderr = "";
          let stdout = "";

          proc.stderr?.on("data", (data) => {
            stderr += data.toString();
          });

          proc.stdout?.on("data", (data) => {
            stdout += data.toString();
          });

          let timedOut = false;
          const timeoutId = setTimeout(() => {
            timedOut = true;
            killProcess(proc, "SIGKILL");
            debugLogger.warn(
              "Paste tool timed out",
              {
                cmd: tool.cmd,
                timeoutMs: 2000,
              },
              "clipboard"
            );
          }, 2000);

          proc.on("close", (code) => {
            if (timedOut) return reject(new Error(`Paste with ${tool.cmd} timed out`));
            clearTimeout(timeoutId);

            if (code === 0) {
              debugLogger.debug("Paste successful", { cmd: tool.cmd }, "clipboard");
              resolve({ restoreComplete: restoreClipboard() });
            } else {
              debugLogger.error(
                "Paste command failed",
                {
                  cmd: tool.cmd,
                  args: loggedArgs,
                  exitCode: code,
                  stderr: stderr.trim(),
                  stdout: stdout.trim(),
                },
                "clipboard"
              );
              reject(
                new Error(
                  `${tool.cmd} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
                )
              );
            }
          });

          proc.on("error", (error) => {
            if (timedOut) return;
            clearTimeout(timeoutId);
            debugLogger.error(
              "Paste command spawn error",
              {
                cmd: tool.cmd,
                error: error.message,
                code: error.code,
              },
              "clipboard"
            );
            reject(error);
          });
        }, delay);
      });

    const failedAttempts = [];
    for (const tool of available) {
      try {
        const pasteResult = await pasteWith(tool);
        this.safeLog(`✅ Paste successful using ${tool.cmd}`);
        debugLogger.info("Paste successful", { tool: tool.cmd }, "clipboard");
        return { method: tool.cmd, ...pasteResult };
      } catch (error) {
        const failureInfo = {
          tool: tool.cmd,
          args: tool.args,
          error: error?.message || String(error),
        };
        failedAttempts.push(failureInfo);
        this.safeLog(`⚠️ Paste with ${tool.cmd} failed:`, error?.message || error);
        debugLogger.warn("Paste tool failed, trying next", failureInfo, "clipboard");
      }
    }

    debugLogger.error("All paste tools failed", { failedAttempts }, "clipboard");

    // xdotool type fallback for terminals where Ctrl+Shift+V simulation fails
    if (isTerminalTarget && xdotoolExists && !isWayland) {
      debugLogger.debug(
        "Trying xdotool type fallback for terminal",
        {
          textLength: clipboard.readText().length,
          targetWindowId,
        },
        "clipboard"
      );
      this.safeLog("🔄 Trying xdotool type fallback for terminal...");
      const textToType = clipboard.readText();
      const typeArgs = targetWindowId
        ? ["windowactivate", "--sync", targetWindowId, "type", "--clearmodifiers", "--", textToType]
        : ["type", "--clearmodifiers", "--", textToType];
      const loggedTypeArgs = [...typeArgs.slice(0, -1), logText(textToType)];

      try {
        const pasteResult = await pasteWith({
          cmd: "xdotool",
          args: typeArgs,
          logArgs: loggedTypeArgs,
        });
        this.safeLog("✅ Paste successful using xdotool type fallback");
        debugLogger.info("Terminal paste successful via xdotool type", {}, "clipboard");
        return { method: "xdotool-type", ...pasteResult };
      } catch (error) {
        const fallbackFailure = {
          tool: "xdotool type",
          args: loggedTypeArgs,
          error: error?.message || String(error),
        };
        failedAttempts.push(fallbackFailure);
        this.safeLog(`⚠️ xdotool type fallback failed:`, error?.message || error);
        debugLogger.warn("xdotool type fallback failed", fallbackFailure, "clipboard");
      }
    }

    const failureSummary =
      failedAttempts.length > 0
        ? `\n\nAttempted tools: ${failedAttempts.map((f) => `${f.tool} (${f.error})`).join(", ")}`
        : "";

    let errorMsg;
    if (isWayland) {
      if (isGnome || isKde) {
        if (!xwaylandAvailable && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting on Wayland requires xdotool (with XWayland) or ydotool (with ydotoold daemon running). Please paste manually with Ctrl+V.";
        } else if (!xdotoolExists && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting requires xdotool (recommended) or ydotool. Please install xdotool or paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but paste simulation failed. Please paste manually with Ctrl+V.";
        }
      } else if (isWlroots) {
        if (!wtypeExists && !xdotoolExists && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting requires wtype (recommended for your compositor) or xdotool. Please install one or paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but paste simulation failed. Please paste manually with Ctrl+V.";
        }
      } else {
        errorMsg =
          "Clipboard copied, but paste simulation failed on Wayland. Please install xdotool or paste manually with Ctrl+V.";
      }
    } else {
      errorMsg =
        "Clipboard copied, but paste simulation failed on X11. Please install xdotool or paste manually with Ctrl+V.";
    }

    if (ydotoolExists && !ydotoolDaemonRunning) {
      errorMsg +=
        "\n\nNote: ydotool is installed but the ydotoold daemon is not running. Start it with: systemctl --user enable --now ydotoold";
    }

    const err = new Error(errorMsg + failureSummary);
    err.code = "PASTE_SIMULATION_FAILED";
    err.failedAttempts = failedAttempts;
    debugLogger.error(
      "Throwing paste simulation failed error",
      {
        errorMsg,
        failedAttempts,
        isWayland,
        isGnome,
        isKde,
        isWlroots,
      },
      "clipboard"
    );
    throw err;
  }

  async checkAccessibilityPermissions(silent = false) {
    if (process.platform !== "darwin") return true;

    if (!silent) {
      const now = Date.now();
      if (now < this.accessibilityCache.expiresAt && this.accessibilityCache.value !== null) {
        return this.accessibilityCache.value;
      }
    }

    const allowed = systemPreferences.isTrustedAccessibilityClient(false);

    if (!silent) {
      this.accessibilityCache = {
        value: allowed,
        expiresAt: Date.now() + ACCESSIBILITY_CHECK_TTL_MS,
      };

      if (!allowed) {
        this.showAccessibilityDialog("not allowed assistive access");
      }
    }

    return allowed;
  }

  showAccessibilityDialog(testError) {
    const isStuckPermission =
      testError.includes("not allowed assistive access") ||
      testError.includes("(-1719)") ||
      testError.includes("(-25006)");

    let dialogMessage;
    if (isStuckPermission) {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions, but it looks like you may have OLD PERMISSIONS from a previous version.

❗ COMMON ISSUE: If you've rebuilt/reinstalled OpenWhispr, the old permissions may be "stuck" and preventing new ones.

🔧 To fix this:
1. Open System Settings → Privacy & Security → Accessibility
2. Look for ANY old "OpenWhispr" entries and REMOVE them (click the - button)
3. Also remove any entries that say "Electron" or have unclear names
4. Click the + button and manually add the NEW OpenWhispr app
5. Make sure the checkbox is enabled
6. Restart OpenWhispr

⚠️ This is especially common during development when rebuilding the app.

📝 Without this permission, text will only copy to clipboard (no automatic pasting).

Would you like to open System Settings now?`;
    } else {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions to paste text into other applications.

📋 Current status: Clipboard copy works, but pasting (Cmd+V simulation) fails.

🔧 To fix this:
1. Open System Settings (or System Preferences on older macOS)
2. Go to Privacy & Security → Accessibility
3. Click the lock icon and enter your password
4. Add OpenWhispr to the list and check the box
5. Restart OpenWhispr

⚠️ Without this permission, dictated text will only be copied to clipboard but won't paste automatically.

💡 In production builds, this permission is required for full functionality.

Would you like to open System Settings now?`;
    }

    const permissionDialog = spawn("osascript", [
      "-e",
      `display dialog "${dialogMessage}" buttons {"Cancel", "Open System Settings"} default button "Open System Settings"`,
    ]);

    permissionDialog.on("close", (dialogCode) => {
      if (dialogCode === 0) {
        this.openSystemSettings();
      }
    });

    permissionDialog.on("error", () => {});
  }

  openSystemSettings() {
    const settingsCommands = [
      ["open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]],
      ["open", ["-b", "com.apple.systempreferences"]],
      ["open", ["/System/Library/PreferencePanes/Security.prefPane"]],
    ];

    let commandIndex = 0;
    const tryNextCommand = () => {
      if (commandIndex < settingsCommands.length) {
        const [cmd, args] = settingsCommands[commandIndex];
        const settingsProcess = spawn(cmd, args);

        settingsProcess.on("error", (error) => {
          commandIndex++;
          tryNextCommand();
        });

        settingsProcess.on("close", (settingsCode) => {
          if (settingsCode !== 0) {
            commandIndex++;
            tryNextCommand();
          }
        });
      } else {
        spawn("open", ["-a", "System Preferences"]).on("error", () => {
          spawn("open", ["-a", "System Settings"]).on("error", () => {});
        });
      }
    };

    tryNextCommand();
  }

  preWarmAccessibility() {
    if (process.platform === "linux") {
      this.resolveLinuxFastPasteBinary();
      return;
    }
    if (process.platform !== "darwin") return;
    this.checkAccessibilityPermissions(true).catch(() => {});
    this.resolveFastPasteBinary();
  }

  async readClipboard() {
    return clipboard.readText();
  }

  // `xwaylandOnly`: where wl-copy is required (#2621), a write it didn't make reaches
  // native Wayland apps only while an OpenWhispr window has focus.
  async writeClipboard(text, webContents = null) {
    if (process.platform === "linux" && this._isWayland()) {
      const wroteWayland = this._writeClipboardWayland(text, webContents);
      return {
        success: true,
        xwaylandOnly: !wroteWayland && getLinuxSessionInfo().requiresWlCopy,
      };
    }
    clipboard.writeText(text);
    return { success: true };
  }

  checkPasteTools() {
    const platform = process.platform;

    if (platform === "darwin") {
      const fastPaste = this.resolveFastPasteBinary();
      return {
        platform: "darwin",
        available: true,
        method: fastPaste ? "cgevent" : "applescript",
        requiresPermission: true,
        tools: [],
      };
    }

    if (platform === "win32") {
      const winFastPaste = this.resolveWindowsFastPasteBinary();
      return {
        platform: "win32",
        available: true,
        method: winFastPaste ? "sendinput" : "powershell",
        requiresPermission: false,
        terminalAware: !!winFastPaste,
        tools: [],
      };
    }

    const {
      isWayland,
      xwaylandAvailable,
      isGnome,
      isKde,
      isWlroots,
      isHyprland,
      isCosmic,
      requiresWlCopy,
    } = getLinuxSessionInfo();
    const linuxFastPaste = this.resolveLinuxFastPasteBinary();
    const hasNativeBinary = !!linuxFastPaste;
    let portalKeysymAvailable = false;
    if (linuxFastPaste && isWayland && (isGnome || isKde)) {
      // spawnSync blocks the main process, so probe the binary only once.
      if (!this.portalKeysymChecked) {
        this.portalKeysymChecked = true;
        try {
          const result = spawnSync(linuxFastPaste, ["--capabilities"], { timeout: 1000 });
          this.portalKeysymAvailable =
            result.status === 0 &&
            result.stdout.toString().split(/\s+/).includes("portal-keysym-v1");
        } catch {}
      }
      portalKeysymAvailable = this.portalKeysymAvailable;
    }

    const tools = [];
    const hasHyprlandShortcut = isWayland && isHyprland && this.commandExists("hyprctl");
    // On COSMIC wtype only pastes into terminals, so it is reported for the setup
    // guidance but never listed as a paste tool or method there.
    const hasWtype = isWayland && (isWlroots || isCosmic) && this.commandExists("wtype");
    const canUseYdotool = this.commandExists("ydotool") && this._isYdotoolDaemonRunning();
    const canUseXdotool = !isWayland || xwaylandAvailable;

    if (!isWayland) {
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else if (isWlroots) {
      if (hasWtype) tools.push("wtype");
      if (hasHyprlandShortcut) tools.push("hyprland-sendshortcut");
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else {
      if (portalKeysymAvailable) tools.push("portal");
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    }

    const hasUinput = this._canAccessUinput();
    const nativeBinaryUsable = hasNativeBinary && (!isWayland || hasUinput || xwaylandAvailable);
    const available = nativeBinaryUsable || tools.length > 0;
    let recommendedInstall;
    if (!nativeBinaryUsable && tools.length === 0) {
      if (!isWayland) {
        recommendedInstall = "xdotool";
      } else if (isWlroots) {
        recommendedInstall = "wtype";
      } else {
        recommendedInstall = "xdotool";
      }
    }

    let method = null;
    if (!isWayland) {
      method = nativeBinaryUsable ? "xtest" : tools[0] || null;
    } else if (hasWtype && isWlroots) {
      method = "wtype";
    } else if (hasHyprlandShortcut) {
      method = "hyprland-sendshortcut";
    } else if ((isGnome || isKde) && portalKeysymAvailable) {
      method = "portal";
    } else if (nativeBinaryUsable) {
      method = "uinput";
    } else {
      method = tools[0] || null;
    }

    return {
      platform: "linux",
      available,
      method,
      requiresPermission: method === "portal",
      isWayland,
      xwaylandAvailable,
      hasNativeBinary,
      hasUinput,
      hasWtype,
      isWlroots,
      isCosmic,
      wlCopyMissing: requiresWlCopy && !this._wlCopyExists(),
      tools,
      recommendedInstall,
    };
  }
}

module.exports = ClipboardManager;
module.exports.parseFastPasteFocus = parseFastPasteFocus;
module.exports.parseWindowsPasteLine = parseWindowsPasteLine;
