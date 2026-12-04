const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

let target;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    sessionId: "test-session",
    _autoLearnMode: "off",
    _autoLearnSynced: true,
    _autoLearnArmed: Ctor.prototype._autoLearnArmed,
    textEditMonitor: null,
    selectionManager: null,
  };
  Ctor.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  assert.ok(handlers.get("paste-text"), "paste-text must be registered");
});

test.after(() => {
  Module._load = originalLoad;
});

test("paste-text reports an onboarding demo no-op without invoking the clipboard", async () => {
  let pasteCalls = 0;
  target.windowManager = { isOnboardingDemoActive: () => true };
  target.clipboardManager = {
    pasteText: async () => {
      pasteCalls += 1;
    },
  };

  const result = await handlers.get("paste-text")({ sender: {} }, "demo transcript");

  assert.deepEqual(result, { success: true, pasted: false });
  assert.equal(pasteCalls, 0);
});

test("paste-text reports pasted only after the clipboard paste completes", async () => {
  const pastes = [];
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async (text, options) => {
      pastes.push({ text, options });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "normal transcript");

  assert.deepEqual(result, { success: true, pasted: true });
  assert.equal(pastes.length, 1);
});

test("paste-text preserves a clipboard-only fallback as not pasted", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false });
});

test("paste-text on Linux hands back the keyboard the assistant panel took before pasting", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const [platform, expected] of [
      ["linux", ["blur", "return", "paste"]],
      ["win32", ["blur", "paste"]],
    ]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const order = [];
      target.windowManager = {
        isOnboardingDemoActive: () => false,
        mainWindow: {
          isDestroyed: () => false,
          isFocused: () => true,
          blur: () => order.push("blur"),
        },
        // blur() leaves X focus on the Linux pill, so the paste would land
        // there instead of the user's app.
        returnLinuxKeyboardFocus: () => order.push("return"),
      };
      target.clipboardManager = {
        pasteText: async () => {
          order.push("paste");
        },
      };

      await handlers.get("paste-text")({ sender: { id: 1 } }, "dictated with the panel open");

      assert.deepEqual(order, expected, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("paste-text tells the renderer why a paste was held back", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, reason: "modifiers-held" }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "held transcript");

  assert.deepEqual(result, { success: true, pasted: false, reason: "modifiers-held" });
});

test("paste-text does not schedule AutoLearn monitoring after a clipboard-only fallback", async (t) => {
  const originalSetTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    target._autoLearnMode = "off";
    target.textEditMonitor = null;
  });
  global.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const monitored = [];
  target._autoLearnMode = "add";
  target.textEditMonitor = {
    lastTargetPid: 42,
    activateTargetPid: async () => true,
    startMonitoring: (...args) => monitored.push(args),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false }),
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "manual transcript", {
    allowClipboardFallback: true,
  });

  assert.deepEqual(result, { success: true, pasted: false });
  assert.deepEqual(monitored, []);
});

test("paste-text serializes only a copied Accessibility denial and skips AutoLearn", async (t) => {
  const originalTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalTimeout;
    target._autoLearnMode = "off";
    target.textEditMonitor = null;
  });
  let scheduled = 0;
  global.setTimeout = () => {
    scheduled += 1;
    return 1;
  };
  target._autoLearnMode = "add";
  target.textEditMonitor = {
    activateTargetPid: async () => true,
    startMonitoring: () => assert.fail("must not monitor denial"),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async (_text, options) => {
      assert.equal(options.silentAccessibilityCheck, true);
      throw Object.assign(new Error("internal detail"), {
        code: "ACCESSIBILITY_PERMISSION_REQUIRED",
        clipboardCopied: true,
      });
    },
  };
  assert.deepEqual(
    await handlers.get("paste-text")({ sender: {} }, "final text", {
      silentAccessibilityCheck: false,
    }),
    {
      success: false,
      pasted: false,
      code: "ACCESSIBILITY_PERMISSION_REQUIRED",
      clipboardCopied: true,
    }
  );
  assert.equal(scheduled, 0);
});

test("paste-text preserves rejection for generic errors and unconfirmed clipboard writes", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  for (const error of [
    new Error("accessibility mentioned in an unrelated failure"),
    Object.assign(new Error("not copied"), { code: "ACCESSIBILITY_PERMISSION_REQUIRED" }),
  ]) {
    target.clipboardManager = {
      pasteText: async () => {
        throw error;
      },
    };
    await assert.rejects(
      handlers.get("paste-text")({ sender: {} }, "text"),
      (thrown) => thrown === error
    );
  }
});

test("Accessibility settings opens the macOS system pane and reports launch failure", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    delete electronStub.shell.openExternal;
  });
  const urls = [];
  electronStub.shell.openExternal = async (url) => {
    urls.push(url);
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), { success: true });
  assert.deepEqual(urls, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  ]);
  electronStub.shell.openExternal = async () => {
    throw new Error("launch failed");
  };
  assert.deepEqual(await handlers.get("open-accessibility-settings")(), {
    success: false,
    error: "launch failed",
  });
});

test("paste-text identifies a missing-Accessibility fallback without turning it into an error", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  target.clipboardManager = {
    pasteText: async () => ({ pasted: false, reason: "accessibility-missing" }),
  };
  assert.deepEqual(await handlers.get("paste-text")({ sender: {} }, "synthetic text"), {
    success: true,
    pasted: false,
    reason: "accessibility-missing",
  });
});

test("raw paste skips smart spacing and AutoLearn", async (t) => {
  const originalSetTimeout = global.setTimeout;
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    target._autoLearnEnabled = false;
    target.textEditMonitor = null;
  });
  global.setTimeout = (callback) => {
    callback();
    return 1;
  };
  const monitored = [];
  target._autoLearnEnabled = true;
  target.textEditMonitor = {
    lastTargetPid: 42,
    activateTargetPid: async () => true,
    startMonitoring: (...args) => monitored.push(args),
  };
  target.windowManager = { isOnboardingDemoActive: () => false };
  const pastes = [];
  target.clipboardManager = {
    pasteText: async (text, options) => {
      pastes.push({ text, options });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la", { raw: true });

  assert.deepEqual(result, { success: true, pasted: true });
  assert.deepEqual(
    pastes.map((paste) => paste.text),
    ["ls -la"]
  );
  assert.equal("raw" in pastes[0].options, false, "the option stays in this handler");
  assert.deepEqual(monitored, []);
});

test("a normal paste still adds its smart space", async () => {
  target.windowManager = { isOnboardingDemoActive: () => false };
  const pastes = [];
  target.clipboardManager = {
    pasteText: async (text) => {
      pastes.push(text);
    },
  };

  await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la");

  assert.deepEqual(pastes, ["ls -la "]);
});

test("raw paste still hands focus back on Linux and Windows", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    for (const [platform, expected] of [
      ["linux", ["blur", "return", "paste ls -la"]],
      ["win32", ["blur", "paste ls -la"]],
    ]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const order = [];
      target.windowManager = {
        isOnboardingDemoActive: () => false,
        mainWindow: {
          isDestroyed: () => false,
          isFocused: () => true,
          blur: () => order.push("blur"),
        },
        returnLinuxKeyboardFocus: () => order.push("return"),
      };
      target.clipboardManager = {
        pasteText: async (text) => {
          order.push(`paste ${text}`);
        },
      };

      await handlers.get("paste-text")({ sender: { id: 1 } }, "ls -la", { raw: true });

      assert.deepEqual(order, expected, platform);
    }
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

// ─── Unconfirmed pastes and their Retry ───────────────────────────────────

// A Windows await-read paste: posted, then the helper's verdict.
function windowsPaste(outcome, { focus } = {}) {
  return {
    method: "sendinput",
    focus: focus ?? {
      foregroundIs: "target",
      foregroundPid: 4242,
      foregroundExe: "Zed.exe",
    },
    restoreComplete: Promise.resolve(),
    deliveryComplete: Promise.resolve(outcome),
  };
}

function onWindows(t, { winTarget = { kind: "win-hwnd", id: "12ABCD", exeName: "Zed.exe" } } = {}) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const saved = {
    selectionManager: target.selectionManager,
    stepHistory: target.stepHistory,
    textEditMonitor: target.textEditMonitor,
  };
  target.selectionManager = { getWinTarget: async () => winTarget };
  target.stepHistory = { currentOwner: () => "account:a" };
  target.windowManager = { isOnboardingDemoActive: () => false };
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    Object.assign(target, saved);
  });
}

test("a Windows paste is pasted only once the helper saw it read", async (t) => {
  onWindows(t);
  target.clipboardManager = {
    pasteText: async () => windowsPaste({ delivered: true, outcome: "read", readMs: 40 }),
  };
  assert.deepEqual(await handlers.get("paste-text")({ sender: { id: 1 } }, "read text"), {
    success: true,
    pasted: true,
  });
});

for (const outcome of ["not-read", "replaced", "no-verdict", "helper-failed"]) {
  test(`a Windows paste with ${outcome} is unconfirmed, with a Retry token and no AutoLearn`, async (t) => {
    onWindows(t);
    const originalSetTimeout = global.setTimeout;
    t.after(() => {
      global.setTimeout = originalSetTimeout;
      target._autoLearnMode = "off";
    });
    global.setTimeout = (callback) => {
      callback();
      return 1;
    };
    const monitored = [];
    target._autoLearnMode = "add";
    target.textEditMonitor = {
      lastTargetPid: 42,
      startMonitoring: (...args) => monitored.push(args),
    };
    target.clipboardManager = {
      pasteText: async () => windowsPaste({ delivered: false, outcome }),
      supportsStrictPasteRetry: async () => true,
    };

    const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "unread text", {
      correlation: { clientTranscriptionId: "client-1", runId: "run-1", text: "never sent" },
    });

    assert.equal(result.success, true);
    assert.equal(result.pasted, false);
    assert.equal(result.reason, "paste-unconfirmed");
    assert.match(result.pasteAttemptId, /^[0-9a-f]{8}$/);
    assert.match(result.recoveryToken, /^[0-9a-f-]{36}$/);
    assert.equal(typeof result.recoveryExpiresAt, "number");
    assert.deepEqual(monitored, [], "an unconfirmed paste never arms AutoLearn");
  });
}

test("an unconfirmed paste without a captured window offers no Retry", async (t) => {
  onWindows(t, { winTarget: null });
  target.clipboardManager = {
    pasteText: async () => windowsPaste({ delivered: false, outcome: "not-read" }),
    supportsStrictPasteRetry: async () => true,
  };
  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "unread text");
  assert.deepEqual(result, {
    success: true,
    pasted: false,
    reason: "paste-unconfirmed",
    retryUnavailable: "paste-target-unavailable",
  });
});

test("a Windows paste receives the target's captured editability", async (t) => {
  onWindows(t, {
    winTarget: {
      kind: "win-hwnd",
      id: "12ABCD",
      exeName: "ApplicationFrameHost.exe",
      isEditable: true,
    },
  });
  let options;
  target.clipboardManager = {
    pasteText: async (_text, pasteOptions) => {
      options = pasteOptions;
      return windowsPaste({ delivered: true, outcome: "read" });
    },
  };

  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "UWP text");

  assert.equal(result.pasted, true);
  assert.equal(options.targetEditable, true);
});

test("an unconfirmed paste offers no Retry with a helper that can't paste strictly", async (t) => {
  onWindows(t, { winTarget: { kind: "win-hwnd", id: "12ABCD", exeName: "Zed.exe", pid: 5150 } });
  for (const supportsStrictPasteRetry of [async () => false, undefined]) {
    target.clipboardManager = {
      pasteText: async () => windowsPaste({ delivered: false, outcome: "not-read" }),
      supportsStrictPasteRetry,
    };
    const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "unread text");
    assert.equal(result.retryUnavailable, "paste-target-unavailable");
    assert.equal(result.recoveryToken, undefined);
  }
});

test("an unconfirmed paste whose keystroke went to another window offers no Retry without the capture's process", async (t) => {
  onWindows(t);
  target.clipboardManager = {
    supportsStrictPasteRetry: async () => true,
    pasteText: async () =>
      windowsPaste(
        { delivered: false, outcome: "not-read" },
        { focus: { foregroundIs: "other", foregroundPid: 99, foregroundExe: "Other.exe" } }
      ),
  };
  const result = await handlers.get("paste-text")({ sender: { id: 1 } }, "unread text");
  assert.equal(result.retryUnavailable, "paste-target-unavailable");
  assert.equal(result.recoveryToken, undefined);
});

async function unconfirmedToken(t, { senderId = 7, winTarget } = {}) {
  onWindows(t, winTarget ? { winTarget } : undefined);
  target.clipboardManager = {
    pasteText: async () => windowsPaste({ delivered: false, outcome: "not-read" }),
    supportsStrictPasteRetry: async () => true,
  };
  const result = await handlers.get("paste-text")({ sender: { id: senderId } }, "retry me", {
    correlation: { clientTranscriptionId: "client-9" },
  });
  return result.recoveryToken;
}

test("Retry pastes the first attempt's exact text into its own window, strictly", async (t) => {
  const token = await unconfirmedToken(t, {
    winTarget: { kind: "win-hwnd", id: "12ABCD", exeName: "Zed.exe", pid: 5150 },
  });
  const retries = [];
  target.clipboardManager = {
    pasteText: async () => assert.fail("Retry never goes through a normal paste"),
    retryPasteStrict: async (text, options) => {
      retries.push({ text, options });
      return windowsPaste({ delivered: true, outcome: "read", readMs: 30 });
    },
  };

  const result = await handlers.get("paste-retry")({ sender: { id: 7 } }, token);

  assert.deepEqual(result, { success: true, pasted: true, retryAvailable: false });
  assert.equal(retries.length, 1);
  assert.equal(retries[0].text, "retry me ", "the smart-spaced text the first attempt pasted");
  assert.equal(retries[0].options.targetWindow, "12ABCD");
  assert.equal(retries[0].options.targetPid, 5150, "the capture's process wins");
  assert.equal(retries[0].options.correlation.clientTranscriptionId, "client-9");
  assert.match(retries[0].options.correlation.retryOf, /^[0-9a-f]{8}$/);
  assert.notEqual(
    retries[0].options.correlation.pasteAttemptId,
    retries[0].options.correlation.retryOf
  );
  // Used up.
  assert.deepEqual(await handlers.get("paste-retry")({ sender: { id: 7 } }, token), {
    success: false,
    pasted: false,
    reason: "paste-retry-expired",
    retryAvailable: false,
  });
});

test("Retry is refused to another window, another account, or a token a newer paste ended", async (t) => {
  let token = await unconfirmedToken(t);
  const retries = [];
  target.clipboardManager = {
    retryPasteStrict: async (text) => {
      retries.push(text);
      return windowsPaste({ delivered: false, outcome: "not-read" });
    },
  };
  // Another window.
  let result = await handlers.get("paste-retry")({ sender: { id: 8 } }, token);
  assert.equal(result.reason, "paste-retry-expired");
  // Another account is in view now.
  target.stepHistory = { currentOwner: () => "account:b" };
  result = await handlers.get("paste-retry")({ sender: { id: 7 } }, token);
  assert.equal(result.reason, "paste-retry-expired");
  target.stepHistory = { currentOwner: () => "account:a" };
  result = await handlers.get("paste-retry")({ sender: { id: 7 } }, token);
  assert.equal(result.reason, "paste-retry-expired", "the account check used the token up");

  // A newer paste from the same window ends the older recovery.
  token = await unconfirmedToken(t);
  target.clipboardManager.pasteText = async () =>
    windowsPaste({ delivered: true, outcome: "read" });
  await handlers.get("paste-text")({ sender: { id: 7 } }, "newer dictation");
  result = await handlers.get("paste-retry")({ sender: { id: 7 } }, token);
  assert.equal(result.reason, "paste-retry-expired");
  assert.deepEqual(retries, []);
});

test("a Retry that remains unconfirmed consumes its token", async (t) => {
  const token = await unconfirmedToken(t);
  const outcomes = [windowsPaste({ delivered: false, outcome: "not-read" })];
  target.clipboardManager = { retryPasteStrict: async () => outcomes.shift() };

  assert.deepEqual(await handlers.get("paste-retry")({ sender: { id: 7 } }, token), {
    success: true,
    pasted: false,
    reason: "paste-unconfirmed",
    retryAvailable: false,
  });
  assert.equal(
    (await handlers.get("paste-retry")({ sender: { id: 7 } }, token)).reason,
    "paste-retry-expired"
  );
});

test("a Retry proven not-sent remains available once, until a later send resolves", async (t) => {
  const token = await unconfirmedToken(t);
  const outcomes = [
    { pasted: false, reason: "paste-not-sent", restoreComplete: Promise.resolve() },
    windowsPaste({ delivered: true, outcome: "read", readMs: 10 }),
  ];
  target.clipboardManager = { retryPasteStrict: async () => outcomes.shift() };

  assert.deepEqual(await handlers.get("paste-retry")({ sender: { id: 7 } }, token), {
    success: true,
    pasted: false,
    reason: "paste-not-sent",
    retryAvailable: true,
  });
  assert.deepEqual(await handlers.get("paste-retry")({ sender: { id: 7 } }, token), {
    success: true,
    pasted: true,
    retryAvailable: false,
  });
});

test("a Retry running refuses a second click", async (t) => {
  const token = await unconfirmedToken(t);
  let finish;
  target.clipboardManager = {
    retryPasteStrict: () =>
      new Promise((resolve) => {
        finish = () => resolve(windowsPaste({ delivered: true, outcome: "read" }));
      }),
  };
  const first = handlers.get("paste-retry")({ sender: { id: 7 } }, token);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await handlers.get("paste-retry")({ sender: { id: 7 } }, token), {
    success: false,
    pasted: false,
    reason: "paste-retry-busy",
    retryAvailable: true,
  });
  finish();
  assert.equal((await first).pasted, true);
});

test("Copy text for an unconfirmed paste waits behind the clipboard queue", async () => {
  const copies = [];
  target.clipboardManager = {
    writeClipboardAfterPastes: async (text) => {
      copies.push(text);
      return { success: true };
    },
  };
  assert.deepEqual(await handlers.get("paste-recovery-copy")({ sender: {} }, "final text"), {
    success: true,
  });
  assert.deepEqual(await handlers.get("paste-recovery-copy")({ sender: {} }, ""), {
    success: false,
  });
  assert.deepEqual(copies, ["final text"]);
});

test("a selection replacement forwards only the sanitized correlation", async () => {
  const calls = [];
  target.selectionManager = {
    replaceSelectedText: async (...args) => {
      calls.push(args);
      return { success: true };
    },
  };
  await handlers.get("replace-selected-text")({ sender: { id: 3 } }, "session", "text", {
    correlation: { clientTranscriptionId: "client-2", runId: 5, text: "secret" },
  });
  assert.deepEqual(calls[0][2].correlation, { clientTranscriptionId: "client-2" });
  target.selectionManager = null;
});
