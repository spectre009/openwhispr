const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

// windows-fast-paste --await-read as Electron sees it: the helper owns the transcript on
// the clipboard and reports Ctrl+V and the first read line by line (the protocol is in
// resources/windows-fast-paste.c). The helper here is a fake process; the real one is
// driven against the real clipboard in windowsFastPasteLive.test.js.

const HELPER = "C:\\fake\\windows-fast-paste.exe";
const NIRCMD = "C:\\fake\\nircmd.exe";
const SESSION_FORMAT = "OpenWhispr Paste Session";
const AWAIT_READ_CAPABILITIES =
  "paste-v1 selection-copy-v1 target-identity-v1 focus-restore-v1 clipboard-wait-v1 await-read-v1";
const OLD_CAPABILITIES = "paste-v1 selection-copy-v1 target-identity-v1 focus-restore-v1";
const TRANSCRIPT = "dictated text";
const ORIGINAL = { type: "text", data: "previous clipboard" };

const FOCUS_LINE =
  "FOCUS restore=already foreground=000000000012ABCD pid=4242 target=target exe=Zed.exe";
const WAIT_LINE = "CLIPBOARD_WAIT 12 busy=0 holders=-";
const POSTED_LINE = "PASTE_POSTED Zed::Window ctrl+v";
const OK_LINE = "PASTE_OK Zed::Window ctrl+v";
const SENT = ["CLIPBOARD_MARKERS 1", FOCUS_LINE, WAIT_LINE, "PASTE_INJECTING", POSTED_LINE];

const fakeClipboard = {
  text: "",
  buffers: {},
  writes: [],
  textReads: 0,
  availableFormats() {
    return this.text ? ["text/plain"] : [];
  },
  readText() {
    this.textReads += 1;
    return this.text;
  },
  readBuffer(format) {
    return Buffer.from(this.buffers[format] ?? "");
  },
  writeText(text) {
    this.writes.push(text);
    this.text = text;
    this.buffers = {};
  },
  readHTML: () => "",
  readRTF: () => "",
  readImage: () => ({ isEmpty: () => true }),
};

function resetClipboard(text = ORIGINAL.data) {
  fakeClipboard.text = text;
  fakeClipboard.buffers = {};
  fakeClipboard.writes = [];
  fakeClipboard.textReads = 0;
}

const clipboardModulePath = require.resolve("../../src/helpers/clipboard");
const originalLoad = Module._load;

// killProcess is mocked so a kill reaches the fake process the same way on every
// platform (on Windows the real one runs taskkill).
function loadManager(spawn) {
  delete require.cache[clipboardModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return {
        clipboard: fakeClipboard,
        systemPreferences: { isTrustedAccessibilityClient: () => true },
      };
    }
    if (request === "child_process") return { ...childProcess, spawn };
    if (request === "../utils/process") {
      return { killProcess: (proc, signal) => proc.kill(signal) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const Manager = require("../../src/helpers/clipboard");
    const manager = new Manager();
    manager.resolveWindowsFastPasteBinary = () => HELPER;
    manager.getNircmdPath = () => NIRCMD;
    return manager;
  } finally {
    Module._load = originalLoad;
  }
}

// `paste(proc, call)` plays the helper for a paste; `capabilities` answers
// --capabilities (null: the probe fails); nircmd exits 0 at once.
function createSpawn(calls, { paste, capabilities = AWAIT_READ_CAPABILITIES } = {}) {
  return function fakeSpawn(command, args = [], options = {}) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 1000 + calls.length;
    proc.exitCode = null;
    const call = { command, args, options, process: proc, closeOnKill: true };
    proc.stdin = {
      on() {},
      end(data) {
        call.stdin = data;
      },
    };
    proc.kill = (signal) => {
      call.killedWith = signal;
      if (call.closeOnKill) process.nextTick(() => proc.exit(null));
    };
    // The helper's C runtime ends its lines with \r\n.
    proc.report = (line) => proc.stdout.emit("data", `${line}\r\n`);
    proc.exit = (code) => {
      if (proc.exitCode !== null) return;
      proc.exitCode = code;
      proc.emit("close", code);
    };
    calls.push(call);
    process.nextTick(() => {
      if (args[0] === "--capabilities") {
        if (capabilities !== null) proc.report(capabilities);
        proc.exit(capabilities === null ? 1 : 0);
      } else if (command === NIRCMD) {
        proc.exit(0);
      } else if (paste) {
        paste(proc, call);
      }
    });
    return proc;
  };
}

const sessionOf = (call) => call.args[call.args.indexOf("--session") + 1];
const pasteCalls = (calls) => calls.filter((call) => call.args[0] !== "--capabilities");

// Prints `lines`, then exits with `code`, or keeps running with STILL_RUNNING.
const STILL_RUNNING = Symbol("still running");
function helperPrinting(lines, code = 0, { holdSession = false } = {}) {
  return (proc, call) => {
    // The session the helper put on the clipboard; a Windows memory block may run
    // past it in NULs.
    if (holdSession) fakeClipboard.buffers = { [SESSION_FORMAT]: `${sessionOf(call)}\0\0` };
    for (const line of lines) proc.report(line);
    if (code !== STILL_RUNNING) proc.exit(code);
  };
}

function recordRestores(manager) {
  const restores = [];
  manager._restoreClipboardAfterDelay = (original, options) => {
    restores.push({ original, options });
    return Promise.resolve();
  };
  return restores;
}

function captureLogs(t) {
  const debugLogger = require("../../src/helpers/debugLogger");
  const logged = [];
  for (const level of ["debug", "info", "warn", "error"]) {
    const original = debugLogger[level];
    debugLogger[level] = (message, data, scope) => logged.push({ level, message, data, scope });
    t.after(() => {
      debugLogger[level] = original;
    });
  }
  return logged;
}

function withWin32(t) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
}

const sessionRestore = (delayMs, call) => ({
  delayMs,
  expectedSession: sessionOf(call),
  sessionFormat: SESSION_FORMAT,
  expectedText: TRANSCRIPT,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

// Every manager registers a process exit listener.
const initialExitListeners = new Set(process.listeners("exit"));
test.afterEach(() => {
  for (const listener of process.listeners("exit")) {
    if (!initialExitListeners.has(listener)) process.removeListener("exit", listener);
  }
});

// Loaded once up front so debugLogger is loaded under the electron mock.
loadManager(createSpawn([]));

test("a restored Windows paste hands the transcript to the helper and restores just after the read", async (t) => {
  withWin32(t);
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([
        ...SENT,
        "PASTE_READ 900 reader=Zed.exe is=target holders=-",
        OK_LINE,
      ]),
    })
  );
  const restores = recordRestores(manager);

  const result = await manager._pasteText(TRANSCRIPT, { targetWindow: "12ABCD" });
  await result.restoreComplete;

  assert.equal(result.method, "sendinput");
  assert.notEqual(result.pasted, false);
  const [probe, paste] = calls;
  assert.deepEqual(probe.args, ["--capabilities"]);
  assert.equal(paste.command, HELPER);
  assert.deepEqual(paste.args.slice(0, 5), [
    "--restore-window",
    "12ABCD",
    "--await-read",
    "3000",
    "--session",
  ]);
  assert.match(sessionOf(paste), /^[0-9a-f-]{36}$/);
  assert.equal(paste.stdin, TRANSCRIPT, "the transcript goes over stdin, never argv");
  assert.deepEqual(paste.options, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  assert.deepEqual(fakeClipboard.writes, [], "Electron never writes the transcript itself");
  assert.deepEqual(restores, [{ original: ORIGINAL, options: sessionRestore(50, paste) }]);
});

// A read never restores sooner than 500 ms after Ctrl+V: an early reader (a clipboard
// monitor ignoring the exclusion markers) must not bring the old clipboard back before
// a slower target pastes. Nothing read: at once. No verdict: the plain 500 ms.
for (const [label, verdictLines, delayMs] of [
  ["a read 120 ms after Ctrl+V", ["PASTE_READ 120 reader=Zed.exe is=target holders=-"], 380],
  ["a read before Ctrl+V", ["PASTE_READ 0 reader=? is=unknown holders=explorer.exe"], 500],
  ["nothing read in the budget", ["PASTE_NOT_READ holders=-"], 0],
  ["no verdict", [], 500],
  ["a verdict it doesn't know", ["PASTE_READ_LATER 5"], 500],
]) {
  test(`a Windows await-read paste restores after ${delayMs} ms on ${label}`, async () => {
    resetClipboard();
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, { paste: helperPrinting([...SENT, ...verdictLines, OK_LINE]) })
    );
    const restores = recordRestores(manager);

    const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
      expectedClipboardText: TRANSCRIPT,
    });
    await result.restoreComplete;

    assert.deepEqual(restores[0].options, sessionRestore(delayMs, calls[0]));
  });
}

test("another copy before the read keeps the new copy: no restore", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([...SENT, "PASTE_REPLACED holders=Ditto.exe", OK_LINE]),
    })
  );
  const restores = recordRestores(manager);

  const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  await result.restoreComplete;

  assert.deepEqual(restores, []);
  assert.deepEqual(fakeClipboard.writes, []);
  const replaced = logged.find((entry) => entry.message === "Paste replaced");
  assert.deepEqual(replaced, {
    level: "debug",
    message: "Paste replaced",
    data: { targetExe: "Zed.exe", holders: ["Ditto.exe"] },
    scope: "clipboard",
  });
});

test("nothing read: a warning, and the user's clipboard back at once without reading the text", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([...SENT, "PASTE_NOT_READ holders=svchost.exe", OK_LINE], 0, {
        holdSession: true,
      }),
    })
  );

  const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  await result.restoreComplete;

  assert.deepEqual(fakeClipboard.writes, [ORIGINAL.data]);
  assert.equal(fakeClipboard.textReads, 0, "the session tag decided");
  const warning = logged.find((entry) => entry.message === "Paste not read");
  assert.deepEqual(warning, {
    level: "warn",
    message: "Paste not read",
    data: { targetExe: "Zed.exe", holders: ["svchost.exe"], budgetMs: 3000, rendered: true },
    scope: "clipboard",
  });
});

test("nothing read and the helper couldn't render: Electron writes the transcript before restoring", async (t) => {
  resetClipboard();
  captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([...SENT, "PASTE_NOT_READ unrendered holders=-", OK_LINE], 0, {
        holdSession: true,
      }),
    })
  );

  const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  await result.restoreComplete;

  // The transcript replaces the empty promise, then the text check restores.
  assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT, ORIGINAL.data]);
  assert.equal(fakeClipboard.text, ORIGINAL.data);
});

// From PASTE_INJECTING on, Ctrl+V may have gone out: never sent again, by the helper
// or by nircmd/PowerShell.
for (const [label, lines, code] of [
  ["exits with an error after PASTE_INJECTING", [FOCUS_LINE, WAIT_LINE, "PASTE_INJECTING"], 1],
  ["is killed after PASTE_INJECTING", [FOCUS_LINE, WAIT_LINE, "PASTE_INJECTING"], null],
  ["dies after Ctrl+V without a verdict", SENT, null],
]) {
  test(`a helper that ${label} is never retried or followed by nircmd`, async (t) => {
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, { paste: helperPrinting(lines, code, { holdSession: true }) })
    );
    const restores = recordRestores(manager);

    const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
      expectedClipboardText: TRANSCRIPT,
    });
    await result.restoreComplete;

    assert.equal(result.method, "sendinput");
    assert.deepEqual(
      calls.map((call) => call.command),
      [HELPER]
    );
    // A helper that died may have left an empty promise: the transcript is written
    // again for a target that hasn't read yet, then the plain restore.
    assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT]);
    assert.deepEqual(restores[0].options, sessionRestore(500, calls[0]));
    assert.equal(
      logged.some((entry) => entry.message === "Windows fast-paste stopped while pasting"),
      !lines.includes(POSTED_LINE)
    );
  });
}

// Before PASTE_INJECTING nothing was sent and Electron never wrote the transcript, so
// it writes it and pastes another way.
for (const [label, paste] of [
  ["exits with an error before PASTE_INJECTING", helperPrinting([FOCUS_LINE], 7)],
  ["exits 0 without ever injecting", helperPrinting([FOCUS_LINE], 0)],
  [
    "cannot start",
    (proc) => {
      proc.pid = undefined;
      proc.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
      proc.exit(-4058);
    },
  ],
]) {
  test(`a helper that ${label} leaves the transcript and falls back once`, async (t) => {
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(createSpawn(calls, { paste }));
    const restores = recordRestores(manager);

    const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
      expectedClipboardText: TRANSCRIPT,
    });
    await result.restoreComplete;

    assert.deepEqual(
      calls.map((call) => [call.command, call.args]),
      [
        [HELPER, calls[0].args],
        [NIRCMD, ["sendkeypress", "ctrl+v"]],
      ]
    );
    assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT]);
    assert.deepEqual(restores[0].options, { delayMs: 500, expectedText: TRANSCRIPT });
    assert.ok(
      logged.some(
        (entry) => entry.message === "Windows fast-paste failed before pasting, falling back"
      )
    );
  });
}

test("an older helper without await-read keeps today's flow", async (t) => {
  withWin32(t);
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      capabilities: OLD_CAPABILITIES,
      paste: helperPrinting([FOCUS_LINE, OK_LINE]),
    })
  );
  const restores = recordRestores(manager);

  for (const text of ["first", "second"]) {
    const result = await manager._pasteText(text, { targetWindow: "12ABCD" });
    await result.restoreComplete;
  }

  assert.deepEqual(fakeClipboard.writes, ["first", "second"], "Electron writes the transcript");
  assert.deepEqual(
    calls.map((call) => call.args),
    [["--capabilities"], ["--restore-window", "12ABCD"], ["--restore-window", "12ABCD"]],
    "capabilities are asked once"
  );
  assert.equal(calls[1].options.stdio[0], "ignore");
  assert.deepEqual(
    restores.map((restore) => restore.options),
    [
      { delayMs: 500, expectedText: "first" },
      { delayMs: 500, expectedText: "second" },
    ]
  );
});

test("a failed capability probe keeps today's flow and is asked again next time", async (t) => {
  withWin32(t);
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, { capabilities: null, paste: helperPrinting([FOCUS_LINE, OK_LINE]) })
  );
  recordRestores(manager);

  await (
    await manager._pasteText("first")
  ).restoreComplete;
  await (
    await manager._pasteText("second")
  ).restoreComplete;

  assert.deepEqual(
    calls.map((call) => call.args[0] ?? null),
    ["--capabilities", null, "--capabilities", null]
  );
  assert.deepEqual(fakeClipboard.writes, ["first", "second"]);
});

test("keeping the transcript on the clipboard (no restore) pastes without --await-read", async (t) => {
  withWin32(t);
  resetClipboard();
  const calls = [];
  const manager = loadManager(createSpawn(calls, { paste: helperPrinting([FOCUS_LINE, OK_LINE]) }));

  await (
    await manager._pasteText(TRANSCRIPT, { restoreClipboard: false })
  ).restoreComplete;

  assert.deepEqual(
    calls.map((call) => call.args),
    [["--capabilities"], []],
    "the capabilities say whether it announces PASTE_INJECTING"
  );
  assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT]);
});

test("the helper's report is read across split and coalesced chunks", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc) => {
        for (const chunk of [
          `${FOCUS_LINE}\r\nCLIPBOARD_WA`,
          "IT 3 busy=0 holders=-\r\nPASTE_INJECTING\r\nPASTE_POSTED Zed::Window ctrl+v\r\nPASTE_READ 3",
          "00 reader=Zed.exe is=target holders=Zed.exe\r\nPASTE_OK Zed::Window ctrl+v",
        ]) {
          proc.stdout.emit("data", chunk);
        }
        proc.exit(0);
      },
    })
  );
  const restores = recordRestores(manager);

  const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  await result.restoreComplete;

  assert.deepEqual(restores[0].options, sessionRestore(200, calls[0]));
  const read = logged.find((entry) => entry.message === "Paste read");
  assert.deepEqual(read.data, {
    readMs: 300,
    readerExe: "Zed.exe",
    readerIs: "target",
    holders: ["Zed.exe"],
    targetExe: "Zed.exe",
  });
  const sent = logged.find((entry) => entry.message === "Paste sent");
  assert.equal(sent.data.clipboardWaitMs, 3);
});

test("the next paste waits until the helper is done and the clipboard restored", async (t) => {
  withWin32(t);
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      // The first helper waits for its read; the second runs straight through. Its
      // stdin is written right after spawn, before this runs.
      paste: (proc, call) =>
        call.stdin === "first"
          ? helperPrinting(SENT, STILL_RUNNING)(proc, call)
          : helperPrinting([...SENT, "PASTE_NOT_READ holders=-", OK_LINE])(proc, call),
    })
  );
  const events = [];
  manager._restoreClipboardAfterDelay = async (_original, { expectedText }) => {
    events.push(`restore:${expectedText}`);
  };

  const first = await manager.pasteText("first");
  const second = manager.pasteText("second");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pasteCalls(calls).length, 1, "the second helper waits");

  const [firstHelper] = pasteCalls(calls);
  firstHelper.process.report("PASTE_READ 40 reader=Zed.exe is=target holders=-");
  firstHelper.process.report(OK_LINE);
  firstHelper.process.exit(0);
  await first.restoreComplete;
  await (
    await second
  ).restoreComplete;

  assert.deepEqual(events, ["restore:first", "restore:second"]);
  assert.deepEqual(
    pasteCalls(calls).map((call) => call.stdin),
    ["first", "second"]
  );
});

test("the helper's wait for a free clipboard is logged, and a wait that hit its cap warns", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([
        "CLIPBOARD_MARKERS 1",
        FOCUS_LINE,
        "CLIPBOARD_WAIT 1003 busy=1 holders=svchost.exe,?",
        "PASTE_INJECTING",
        POSTED_LINE,
        "PASTE_READ 30 reader=? is=unknown holders=-",
        OK_LINE,
      ]),
    })
  );
  recordRestores(manager);

  const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
    targetWindow: "12ABCD",
  });
  await result.restoreComplete;

  const sent = logged.find((entry) => entry.message === "Paste sent");
  const { elapsedMs, ...data } = sent.data;
  assert.equal(typeof elapsedMs, "number");
  assert.deepEqual(data, {
    method: "sendinput",
    targetWindow: "12ABCD",
    focusRestore: "already",
    foregroundWindow: "000000000012ABCD",
    foregroundPid: 4242,
    foregroundIs: "target",
    foregroundExe: "Zed.exe",
    windowClass: "Zed::Window",
    keys: "ctrl+v",
    restoreClipboard: true,
    awaitRead: true,
    historyExcluded: true,
    clipboardWaitMs: 1003,
    clipboardBusy: true,
    clipboardHolders: ["svchost.exe", "?"],
  });
  assert.equal(sent.level, "info");
  assert.deepEqual(
    logged.find((entry) => entry.message === "Clipboard stayed busy, pasted anyway"),
    {
      level: "warn",
      message: "Clipboard stayed busy, pasted anyway",
      data: {
        clipboardWaitMs: 1003,
        clipboardHolders: ["svchost.exe", "?"],
        targetExe: "Zed.exe",
        awaitRead: true,
      },
      scope: "clipboard",
    }
  );
  const read = logged.find((entry) => entry.message === "Paste read");
  assert.equal(read.level, "debug");
  assert.deepEqual(read.data, {
    readMs: 30,
    readerExe: null,
    readerIs: "unknown",
    holders: [],
    targetExe: "Zed.exe",
  });
});

test("the plain paste logs the helper's clipboard wait too", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([
        FOCUS_LINE,
        "CLIPBOARD_WAIT 1001 busy=1 holders=Some App.exe",
        OK_LINE,
      ]),
    })
  );
  recordRestores(manager);

  await (
    await manager.pasteWithFastPaste(HELPER, ORIGINAL, { expectedClipboardText: TRANSCRIPT })
  ).restoreComplete;

  const sent = logged.find((entry) => entry.message === "Paste sent");
  assert.equal(sent.data.awaitRead, false);
  assert.equal(sent.data.clipboardWaitMs, 1001);
  assert.equal(sent.data.clipboardBusy, true);
  assert.deepEqual(sent.data.clipboardHolders, ["Some App.exe"]);
  const busy = logged.find((entry) => entry.message === "Clipboard stayed busy, pasted anyway");
  assert.equal(busy.level, "warn");
  assert.equal(busy.data.awaitRead, false);
});

test("a helper still running past its budget is killed and the paste is not sent again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(createSpawn(calls, { paste: helperPrinting(SENT, STILL_RUNNING) }));
  const restores = recordRestores(manager);

  const pasting = manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  t.mock.timers.tick(10);
  await settle();
  const result = await pasting;

  t.mock.timers.tick(5999);
  assert.equal(calls[0].killedWith, undefined, "the budget and the helper's own work fit");
  t.mock.timers.tick(1);
  assert.equal(calls[0].killedWith, "SIGKILL");
  await result.restoreComplete;

  assert.equal(calls.length, 1);
  assert.deepEqual(restores[0].options, sessionRestore(500, calls[0]));
});

test("a killed helper that never exits is restored by its session tag alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc, call) => {
        call.closeOnKill = false;
        helperPrinting(SENT, STILL_RUNNING)(proc, call);
      },
    })
  );
  const restores = recordRestores(manager);

  const pasting = manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  t.mock.timers.tick(10);
  await settle();
  const result = await pasting;
  t.mock.timers.tick(6000);
  t.mock.timers.tick(1000);
  await result.restoreComplete;

  // It may still own an unrendered transcript, so the text is never read.
  assert.deepEqual(restores[0].options, {
    delayMs: 500,
    expectedSession: sessionOf(calls[0]),
    sessionFormat: SESSION_FORMAT,
  });
  assert.deepEqual(fakeClipboard.writes, []);
});

test("a helper killed before PASTE_INJECTING falls back once its exit shows it sent nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, { paste: helperPrinting([FOCUS_LINE], STILL_RUNNING) })
  );
  recordRestores(manager);

  const pasting = manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(6000);
  await settle();
  t.mock.timers.tick(30);
  await settle();
  await pasting;

  assert.equal(calls[0].killedWith, "SIGKILL");
  assert.deepEqual(
    calls.map((call) => call.command),
    [HELPER, NIRCMD]
  );
  assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT]);
});

test("a helper that can't be stopped before PASTE_INJECTING is not retried: unconfirmed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc, call) => {
        call.closeOnKill = false;
        proc.report(FOCUS_LINE);
      },
    })
  );

  const pasting = manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
    expectedClipboardText: TRANSCRIPT,
  });
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(6000);
  t.mock.timers.tick(1000);
  const result = await pasting;

  // Its PASTE_INJECTING may never have reached the pipe: never pasted again, and
  // never reported as pasted either.
  assert.deepEqual(await result.deliveryComplete, { delivered: false, outcome: "helper-failed" });
  assert.equal(result.focus.foregroundExe, "Zed.exe");
  assert.equal(calls.length, 1);
  assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT], "the user can still paste it");
});

test("no log line carries the transcript", async (t) => {
  const logged = captureLogs(t);
  const transcript = "Canary transcript 7f3e9 with a second line\nand more";
  for (const lines of [
    [...SENT, "PASTE_READ 40 reader=Zed.exe is=target holders=-", OK_LINE],
    [...SENT, "PASTE_NOT_READ unrendered holders=svchost.exe", OK_LINE],
    [...SENT, "PASTE_REPLACED holders=-", OK_LINE],
    [FOCUS_LINE, "CLIPBOARD_WAIT 1000 busy=1 holders=?", "PASTE_INJECTING", POSTED_LINE],
    [FOCUS_LINE],
  ]) {
    resetClipboard();
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        paste: helperPrinting(lines, lines.length === 1 ? 7 : 0, { holdSession: true }),
      })
    );
    manager._restoreClipboardAfterDelay = async () => {};
    const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
      expectedClipboardText: transcript,
    });
    await result.restoreComplete;
  }

  assert.ok(logged.length > 10);
  const written = JSON.stringify(logged);
  for (const fragment of ["Canary", "7f3e9", "second line"]) {
    assert.equal(written.includes(fragment), false, fragment);
  }
});

test("report lines parse with spaces in names and \\r\\n endings", () => {
  const { parseWindowsPasteLine } = require("../../src/helpers/clipboard");
  assert.deepEqual(
    parseWindowsPasteLine("PASTE_READ 12 reader=Some App.exe is=child holders=Some App.exe,?\r"),
    {
      type: "verdict",
      verdict: {
        verdict: "read",
        readMs: 12,
        readerExe: "Some App.exe",
        readerIs: "child",
        holders: ["Some App.exe", "?"],
      },
    }
  );
  assert.deepEqual(parseWindowsPasteLine("PASTE_NOT_READ unrendered holders=-"), {
    type: "verdict",
    verdict: { verdict: "not-read", rendered: false, holders: [] },
  });
  assert.deepEqual(parseWindowsPasteLine("PASTE_POSTED Some Class ctrl+shift+v"), {
    type: "posted",
    windowClass: "Some Class",
    keys: "ctrl+shift+v",
  });
  assert.deepEqual(
    parseWindowsPasteLine(
      "PASTE_READER pid=17700 session=1 parent=2096 parentSession=0 " +
        "targetPid=18988 targetSession=1 targetParent=2284 targetParentSession=0"
    ),
    {
      type: "reader",
      reader: {
        readerPid: 17700,
        readerSession: 1,
        readerParentPid: 2096,
        readerParentSession: 0,
        targetPid: 18988,
        targetSession: 1,
        targetParentPid: 2284,
        targetParentSession: 0,
      },
    }
  );
  assert.deepEqual(parseWindowsPasteLine("CLIPBOARD_WAIT 0 busy=0 holders=-\r"), {
    type: "wait",
    wait: { clipboardWaitMs: 0, clipboardBusy: false, clipboardHolders: [] },
  });
  assert.deepEqual(parseWindowsPasteLine("PASTE_OK Tauri Window ctrl+v\r"), {
    type: "ok",
    windowClass: "Tauri Window",
    keys: "ctrl+v",
  });
  assert.deepEqual(parseWindowsPasteLine("CLIPBOARD_MARKERS 0"), {
    type: "markers",
    historyExcluded: false,
  });
});

// A transcript for a remote-desktop or VM client goes on unmarked, so its clipboard
// redirection forwards it; the log says which.
for (const [label, markerLines, historyExcluded] of [
  ["kept out of clipboard history", ["CLIPBOARD_MARKERS 1"], true],
  ["left unmarked for a remote-desktop or VM client", ["CLIPBOARD_MARKERS 0"], false],
  ["from a helper that doesn't say", [], null],
]) {
  test(`Paste sent logs historyExcluded for a transcript ${label}`, async (t) => {
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        paste: helperPrinting([
          ...markerLines,
          FOCUS_LINE,
          WAIT_LINE,
          "PASTE_INJECTING",
          POSTED_LINE,
          "PASTE_NOT_READ holders=-",
          OK_LINE,
        ]),
      })
    );
    recordRestores(manager);

    await (
      await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
        expectedClipboardText: TRANSCRIPT,
      })
    ).restoreComplete;

    const sent = logged.find((entry) => entry.message === "Paste sent");
    assert.equal(sent.data.historyExcluded, historyExcluded);
  });
}

// Plain paste ("Keep transcription in clipboard"): Electron wrote the transcript, and a
// helper with clipboard-wait-v1 says PASTE_INJECTING before its keystroke.
const PLAIN_INJECTING = [FOCUS_LINE, WAIT_LINE, "PASTE_INJECTING"];
const plainPaste = (manager, announcesInjecting = true) =>
  manager.pasteWithFastPaste(HELPER, null, {
    expectedClipboardText: TRANSCRIPT,
    announcesInjecting,
  });
// Long enough for a second fallback to have started, had there been one.
const afterFallbacks = () => new Promise((resolve) => setTimeout(resolve, 100));
const commandsOf = (calls) => calls.map((call) => call.command);

test("a plain paste reads its helper's report across split lines, class spaces included", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc) => {
        for (const chunk of [
          `${FOCUS_LINE}\r\nCLIPBOARD_WA`,
          "IT 4 busy=0 holders=-\r\nPASTE_INJ",
          "ECTING\r\nPASTE_OK Tauri Window ctrl+shift+v\r\n",
        ]) {
          proc.stdout.emit("data", chunk);
        }
        proc.exit(0);
      },
    })
  );

  await (
    await plainPaste(manager)
  ).restoreComplete;

  assert.deepEqual(commandsOf(calls), [HELPER]);
  const sent = logged.find((entry) => entry.message === "Paste sent").data;
  assert.equal(sent.windowClass, "Tauri Window");
  assert.equal(sent.keys, "ctrl+shift+v");
  assert.equal(sent.clipboardWaitMs, 4);
  assert.equal(sent.awaitRead, false);
  assert.equal(sent.historyExcluded, false);
});

for (const announcesInjecting of [true, false]) {
  test(`a helper that can't start falls back once${announcesInjecting ? "" : " (older helper)"}`, async () => {
    resetClipboard();
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        // Node emits error, then close, for a failed start.
        paste: (proc) => {
          proc.pid = undefined;
          proc.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
          proc.exit(-4071);
        },
      })
    );

    await plainPaste(manager, announcesInjecting);
    await afterFallbacks();

    assert.deepEqual(commandsOf(calls), [HELPER, NIRCMD]);
  });
}

test("a plain helper that fails before PASTE_INJECTING falls back", async (t) => {
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, { paste: helperPrinting([FOCUS_LINE, WAIT_LINE], 1) })
  );

  await plainPaste(manager);
  await afterFallbacks();

  assert.deepEqual(commandsOf(calls), [HELPER, NIRCMD]);
  assert.ok(logged.some((entry) => entry.message === "Windows fast-paste failed, falling back"));
});

for (const code of [1, null]) {
  test(`a plain helper that ${code === null ? "dies" : "fails"} after PASTE_INJECTING is not pasted again`, async (t) => {
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, { paste: helperPrinting(PLAIN_INJECTING, code) })
    );

    await assert.rejects(plainPaste(manager), (error) => error.pasteMayHavePosted === true);
    await afterFallbacks();

    assert.deepEqual(commandsOf(calls), [HELPER]);
    const warning = logged.find((entry) => entry.message.startsWith("Windows fast-paste stopped"));
    assert.equal(warning.level, "warn");
    assert.equal(warning.data.code, code);
    assert.equal(warning.data.foregroundExe, "Zed.exe");
  });
}

test("a plain helper still running at 3.5 s before PASTE_INJECTING is killed, then replaced", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, { paste: helperPrinting([FOCUS_LINE], STILL_RUNNING) })
  );

  const pasting = plainPaste(manager);
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(3499);
  assert.equal(calls[0].killedWith, undefined, "the watchdog covers the 1 s clipboard wait");
  t.mock.timers.tick(1);
  assert.equal(calls[0].killedWith, "SIGKILL");
  // Its exit shows it never sent the keystroke.
  await settle();
  t.mock.timers.tick(30);
  await settle();
  await pasting;

  assert.deepEqual(commandsOf(calls), [HELPER, NIRCMD]);
});

test("a plain helper still running after PASTE_INJECTING is killed and not pasted again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, { paste: helperPrinting(PLAIN_INJECTING, STILL_RUNNING) })
  );

  const pasting = plainPaste(manager);
  const rejected = assert.rejects(pasting, (error) => error.pasteMayHavePosted === true);
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(3500);
  await settle();
  t.mock.timers.tick(2000);
  await rejected;

  assert.equal(calls[0].killedWith, "SIGKILL");
  assert.deepEqual(commandsOf(calls), [HELPER]);
});

test("a killed plain helper that never exits is not pasted again: its line may be unread", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc, call) => {
        call.closeOnKill = false;
        proc.report(FOCUS_LINE);
      },
    })
  );

  const pasting = plainPaste(manager);
  const rejected = assert.rejects(pasting, (error) => error.pasteMayHavePosted === true);
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(3500);
  t.mock.timers.tick(1000);
  await rejected;

  assert.deepEqual(commandsOf(calls), [HELPER]);
});

test("an older plain helper keeps its 2 s watchdog and falls back at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard();
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc, call) => {
        call.closeOnKill = false;
        proc.report(FOCUS_LINE);
      },
    })
  );

  const pasting = plainPaste(manager, false);
  t.mock.timers.tick(10);
  await settle();
  t.mock.timers.tick(1999);
  assert.equal(calls[0].killedWith, undefined);
  t.mock.timers.tick(1);
  assert.equal(calls[0].killedWith, "SIGKILL");
  t.mock.timers.tick(30);
  await settle();
  await pasting;

  assert.deepEqual(commandsOf(calls), [HELPER, NIRCMD]);
});

// The capabilities decide: only a helper with clipboard-wait-v1 announces PASTE_INJECTING.
for (const [capabilities, label, commands] of [
  [AWAIT_READ_CAPABILITIES, "is not pasted again", [HELPER]],
  [OLD_CAPABILITIES, "from an older helper still falls back", [HELPER, NIRCMD]],
]) {
  test(`a kept-in-clipboard paste that fails after the keystroke ${label}`, async (t) => {
    withWin32(t);
    resetClipboard();
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, { capabilities, paste: helperPrinting(PLAIN_INJECTING, 1) })
    );

    const pasting = manager._pasteText(TRANSCRIPT, { restoreClipboard: false });
    if (commands.length === 1) {
      await assert.rejects(pasting, (error) => error.pasteMayHavePosted === true);
    } else {
      await pasting;
    }
    await afterFallbacks();

    assert.deepEqual(commandsOf(pasteCalls(calls)), commands);
    assert.deepEqual(fakeClipboard.writes, [TRANSCRIPT], "Electron wrote it before the paste");
  });
}

// ─── Terminal delivery and the strict Retry ──────────────────────────────

const STRICT_CAPABILITIES = `${AWAIT_READ_CAPABILITIES} strict-target-v1`;

// The paste settles at PASTE_POSTED; `deliveryComplete` is the helper's verdict, once it
// is done. Only a read is delivered; everything else after the keystroke is unconfirmed.
for (const [label, lines, code, expected] of [
  [
    "a read",
    [...SENT, "PASTE_READ 120 reader=Zed.exe is=target holders=-", OK_LINE],
    0,
    { delivered: true, outcome: "read", readMs: 120, readerIs: "target" },
  ],
  [
    "a windowless Zed-style read",
    [...SENT, "PASTE_READ 0 reader=? is=unknown holders=-", OK_LINE],
    0,
    { delivered: true, outcome: "read", readMs: 0, readerIs: "unknown" },
  ],
  [
    "a Remote Desktop transport read",
    [...SENT, "PASTE_READ 0 reader=msrdc.exe is=transport holders=-", OK_LINE],
    0,
    { delivered: true, outcome: "read", readMs: 0, readerIs: "transport" },
  ],
  [
    "a clipboard service read",
    [...SENT, "PASTE_READ 0 reader=svchost.exe is=other holders=-", OK_LINE],
    0,
    { delivered: false, outcome: "read-other", readMs: 0, readerIs: "other" },
  ],
  [
    "an OpenWhispr read",
    [...SENT, "PASTE_READ 0 reader=OpenWhispr.exe is=self holders=-", OK_LINE],
    0,
    { delivered: false, outcome: "read-self", readMs: 0, readerIs: "self" },
  ],
  [
    "nothing read",
    [...SENT, "PASTE_NOT_READ holders=-", OK_LINE],
    0,
    { delivered: false, outcome: "not-read" },
  ],
  [
    "another copy",
    [...SENT, "PASTE_REPLACED holders=Ditto.exe", OK_LINE],
    0,
    { delivered: false, outcome: "replaced" },
  ],
  ["no verdict", SENT, null, { delivered: false, outcome: "no-verdict" }],
  [
    "a helper that stopped after PASTE_INJECTING",
    [FOCUS_LINE, WAIT_LINE, "PASTE_INJECTING"],
    1,
    { delivered: false, outcome: "helper-failed" },
  ],
]) {
  test(`deliveryComplete after ${label}: ${expected.outcome}`, async (t) => {
    resetClipboard();
    captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, { paste: helperPrinting(lines, code, { holdSession: true }) })
    );
    recordRestores(manager);

    const result = await manager.pasteWithFastPasteAwaitRead(HELPER, ORIGINAL, {
      expectedClipboardText: TRANSCRIPT,
    });
    assert.deepEqual(await result.deliveryComplete, expected);
    await result.restoreComplete;
    assert.deepEqual(
      calls.map((call) => call.command),
      [HELPER],
      "never pasted again"
    );
  });
}

for (const [editable, delivered] of [
  [true, true],
  [false, false],
]) {
  test(`a UWP clipboard broker read is ${delivered ? "delivered in an editable control" : "unconfirmed outside one"}`, async (t) => {
    withWin32(t);
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        paste: helperPrinting([
          "CLIPBOARD_MARKERS 1",
          "FOCUS restore=already foreground=000000000001030C pid=18988 target=target " +
            "exe=ApplicationFrameHost.exe",
          WAIT_LINE,
          "PASTE_INJECTING",
          "PASTE_POSTED ApplicationFrameWindow ctrl+v",
          "PASTE_READER pid=17700 session=1 parent=2096 parentSession=0 " +
            "targetPid=18988 targetSession=1 targetParent=2284 targetParentSession=0",
          "PASTE_READ 48 reader=svchost.exe is=other holders=svchost.exe",
          "PASTE_OK ApplicationFrameWindow ctrl+v",
        ]),
      })
    );
    recordRestores(manager);

    const result = await manager._pasteText(TRANSCRIPT, {
      restoreClipboard: true,
      targetEditable: editable,
      targetWindow: "000000000001030C",
    });

    assert.deepEqual(await result.deliveryComplete, {
      delivered,
      outcome: delivered ? "read" : "read-other",
      readMs: 48,
      readerIs: delivered ? "uwp-broker" : "other",
    });
    await result.restoreComplete;
    const read = logged.find((entry) => entry.message === "Paste read");
    assert.equal(read.data.readerPid, 17700);
    assert.equal(read.data.readerSession, 1);
    assert.equal(read.data.targetPid, 18988);
    assert.equal(read.data.targetSession, 1);
    const sent = logged.find((entry) => entry.message === "Paste sent");
    assert.equal(sent.data.targetEditable, editable);
  });
}

test("the verdict settles before the restore's delay; the clipboard queue still waits for the restore", async (t) => {
  withWin32(t);
  resetClipboard();
  captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: (proc, call) =>
        call.stdin === "first"
          ? helperPrinting([...SENT, "PASTE_NOT_READ holders=-", OK_LINE])(proc, call)
          : helperPrinting([...SENT, "PASTE_READ 5 reader=Zed.exe is=target holders=-", OK_LINE])(
              proc,
              call
            ),
    })
  );
  let releaseRestore;
  const events = [];
  manager._restoreClipboardAfterDelay = (_original, { expectedText }) => {
    events.push(`restore-start:${expectedText}`);
    return new Promise((resolve) => {
      releaseRestore = () => {
        events.push(`restored:${expectedText}`);
        resolve();
      };
    });
  };

  const first = await manager.pasteText("first");
  assert.deepEqual(await first.deliveryComplete, { delivered: false, outcome: "not-read" });
  events.push("delivered:first");
  const second = manager.pasteText("second");
  const copy = manager.writeClipboardAfterPastes("copied");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(pasteCalls(calls).length, 1, "the next paste waits for the restore");
  assert.deepEqual(fakeClipboard.writes, [], "and so does the copy");
  releaseRestore();
  const secondResult = await second;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(fakeClipboard.writes, [], "the copy waits for the second restore too");
  releaseRestore();
  await secondResult.restoreComplete;
  assert.deepEqual(await copy, { success: true });
  assert.deepEqual(fakeClipboard.writes, ["copied"]);
  assert.deepEqual(events, [
    "restore-start:first",
    "delivered:first",
    "restored:first",
    "restore-start:second",
    "restored:second",
  ]);
});

test("every log line of an attempt carries its id and the dictation's correlation, never text", async (t) => {
  withWin32(t);
  resetClipboard();
  const logged = captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      paste: helperPrinting([...SENT, "PASTE_NOT_READ holders=-", OK_LINE], 0, {
        holdSession: true,
      }),
    })
  );
  recordRestores(manager);

  const result = await manager._pasteText(TRANSCRIPT, {
    targetWindow: "12ABCD",
    correlation: { clientTranscriptionId: "client-1", runId: "run-1", pasteAttemptId: "a1b2c3d4" },
  });
  await result.deliveryComplete;
  await result.restoreComplete;

  for (const message of ["Paste sent", "Paste not read"]) {
    const entry = logged.find((candidate) => candidate.message === message);
    assert.equal(entry.data.pasteAttemptId, "a1b2c3d4", message);
    assert.equal(entry.data.clientTranscriptionId, "client-1", message);
    assert.equal(entry.data.runId, "run-1", message);
  }
  // Without the caller's id, each attempt gets its own short one.
  resetClipboard();
  const again = await manager._pasteText(TRANSCRIPT, {});
  await again.deliveryComplete;
  const ids = logged
    .filter((entry) => entry.message === "Paste sent")
    .map((entry) => entry.data.pasteAttemptId);
  assert.equal(ids.length, 2);
  assert.match(ids[1], /^[0-9a-f]{8}$/);
  assert.notEqual(ids[1], ids[0]);
  assert.ok(!JSON.stringify(logged).includes(TRANSCRIPT));
});

test("a strict Retry goes to the captured window only, and is pasted only once read", async (t) => {
  withWin32(t);
  resetClipboard();
  captureLogs(t);
  const calls = [];
  const manager = loadManager(
    createSpawn(calls, {
      capabilities: STRICT_CAPABILITIES,
      paste: helperPrinting([...SENT, "PASTE_READ 60 reader=Zed.exe is=target holders=-", OK_LINE]),
    })
  );
  recordRestores(manager);

  const result = await manager.retryPasteStrict(TRANSCRIPT, {
    targetWindow: "12ABCD",
    targetPid: 4242,
    correlation: { pasteAttemptId: "beefcafe", retryOf: "a1b2c3d4" },
  });
  const [paste] = pasteCalls(calls);
  assert.deepEqual(paste.args.slice(0, 5), [
    "--restore-window",
    "12ABCD",
    "--await-read",
    "3000",
    "--session",
  ]);
  assert.deepEqual(paste.args.slice(-3), ["--strict-target", "--expect-pid", "4242"]);
  assert.equal(paste.stdin, TRANSCRIPT);
  assert.deepEqual(await result.deliveryComplete, {
    delivered: true,
    outcome: "read",
    readMs: 60,
    readerIs: "target",
  });
});

// A refused or failed strict paste sent nothing: never nircmd, PowerShell or the
// window in front, and the user's clipboard comes back if the helper had taken it.
for (const [label, lines, code, reason, detail] of [
  ["the window is gone", ["STRICT_TARGET_REFUSED gone"], 9, "paste-target-unavailable", "gone"],
  [
    "another window is in front",
    ["CLIPBOARD_MARKERS 1", FOCUS_LINE, WAIT_LINE, "STRICT_TARGET_REFUSED not-foreground"],
    9,
    "paste-target-unavailable",
    "not-foreground",
  ],
  ["the helper fails before the keystroke", [FOCUS_LINE], 7, "paste-not-sent", undefined],
]) {
  test(`a strict Retry when ${label} is refused without a fallback`, async (t) => {
    withWin32(t);
    resetClipboard();
    const logged = captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        capabilities: STRICT_CAPABILITIES,
        paste: helperPrinting(lines, code, { holdSession: lines.length > 1 }),
      })
    );
    const restores = recordRestores(manager);

    const result = await manager.retryPasteStrict(TRANSCRIPT, {
      targetWindow: "12ABCD",
      targetPid: 4242,
    });
    await result.restoreComplete;

    assert.equal(result.pasted, false);
    assert.equal(result.reason, reason);
    assert.equal(result.detail, detail);
    assert.equal(result.deliveryComplete, undefined);
    assert.deepEqual(commandsOf(pasteCalls(calls)), [HELPER], "never nircmd or PowerShell");
    assert.deepEqual(fakeClipboard.writes, [], "Electron never writes the transcript");
    assert.deepEqual(restores[0].options, {
      delayMs: 0,
      expectedSession: sessionOf(pasteCalls(calls)[0]),
      sessionFormat: SESSION_FORMAT,
      expectedText: TRANSCRIPT,
    });
    assert.ok(logged.some((entry) => entry.message === "Paste retry not sent"));
  });
}

for (const [label, capabilities, options] of [
  [
    "a helper without strict-target-v1",
    AWAIT_READ_CAPABILITIES,
    { targetWindow: "12ABCD", targetPid: 4242 },
  ],
  ["no captured window", STRICT_CAPABILITIES, { targetWindow: null, targetPid: 4242 }],
  ["no process for the window", STRICT_CAPABILITIES, { targetWindow: "12ABCD", targetPid: null }],
]) {
  test(`a strict Retry with ${label} never runs a paste`, async (t) => {
    withWin32(t);
    resetClipboard();
    captureLogs(t);
    const calls = [];
    const manager = loadManager(
      createSpawn(calls, {
        capabilities,
        paste: () => assert.fail("no paste may run"),
      })
    );

    const result = await manager.retryPasteStrict(TRANSCRIPT, options);

    assert.equal(result.pasted, false);
    assert.equal(result.reason, "paste-target-unavailable");
    assert.deepEqual(pasteCalls(calls), []);
    assert.deepEqual(fakeClipboard.writes, []);
  });
}

test("only a Windows helper with strict-target-v1 and await-read-v1 can take a Retry", async (t) => {
  withWin32(t);
  for (const [capabilities, expected] of [
    [STRICT_CAPABILITIES, true],
    [AWAIT_READ_CAPABILITIES, false],
    [OLD_CAPABILITIES, false],
    [null, false],
  ]) {
    const manager = loadManager(createSpawn([], { capabilities }));
    assert.equal(await manager.supportsStrictPasteRetry(), expected, String(capabilities));
  }
  const manager = loadManager(createSpawn([], { capabilities: STRICT_CAPABILITIES }));
  manager.resolveWindowsFastPasteBinary = () => null;
  assert.equal(await manager.supportsStrictPasteRetry(), false, "no helper");
});
