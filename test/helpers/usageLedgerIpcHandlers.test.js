const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const { memoryUsageLedger } = require("./harness/usageLedgerMemory.js");
const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");

// Insights › AI usage, the requests main sends for a renderer or for itself,
// through the real handlers (ipcHandlers.js setupHandlers) with Electron, the
// account token and the network stubbed: Anthropic (tokens; an HTTP failure's
// code; a cut-off reply our check refuses), OpenWhispr Cloud's dictation
// upload (its audio and model from the answer, its client id), Cloud
// reasoning, and the Cloud agent stream (a reported usage chunk; a stopped
// turn's request cancelled after it was sent). Each under the renderer's
// operation when one came with it. Synthetic text and ids only.

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "usage-ledger-ipc-"));
const usage = memoryUsageLedger();
let answer = async () => new Response("{}", { status: 500 });

const electronStub = {
  app: {
    getPath: () => userData,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: (url, init) => answer(url, init) },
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
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: (url, init) => answer(url, init),
      closeAllConnections: async () => {},
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./usageLedger") return { registerUsageLedgerIpc: () => usage.ledger };
    if (request === "./tokenStore") {
      return {
        get: () => "account-token",
        getState: () => ({ token: "account-token", generation: 1 }),
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") return { broadcastToWindows: () => {} };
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

function sender() {
  const emitter = new EventEmitter();
  emitter.id = 7;
  emitter.sent = [];
  emitter.send = (channel, payload) => emitter.sent.push([channel, payload]);
  emitter.isDestroyed = () => false;
  return emitter;
}

const handlerTarget = {
  sessionId: "test-session",
  environmentManager: { getAnthropicKey: () => "sk-ant-test" },
  _agentStreamRequests: new AgentStreamRequestRegistry(),
  _cloudReasonRequests: new AgentStreamRequestRegistry(),
  _cloudTranscriptionRequests: new AgentStreamRequestRegistry(),
};
test.before(() => {
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  Ctor.prototype.setupHandlers.call(
    new Proxy(handlerTarget, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
});

test.after(() => {
  // setupHandlers opened the activation store in userData, and Windows can't
  // remove a folder holding an open database.
  handlerTarget.metaActivation?.dispose?.();
  Module._load = originalLoad;
  fs.rmSync(userData, { recursive: true, force: true });
});

const rowsSince = (count) => usage.list().slice(count);
const ref = (feature, operationId) => ({ operationId, feature });

test("Anthropic: one row per send, its tokens, an HTTP failure's code, a refused reply marked rejected", async () => {
  const before = usage.list().length;
  const anthropic = handlers.get("process-anthropic-reasoning");
  answer = async (url) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    return Response.json({
      model: "claude-sonnet-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Styled." }],
      usage: { input_tokens: 120, output_tokens: 9, cache_read_input_tokens: 2000 },
    });
  };
  const ok = await anthropic({ sender: {} }, "hello", "claude-sonnet-5", null, {
    systemPrompt: "Restyle.",
    usage: ref("styles", "renderer-op-0001"),
  });
  assert.equal(ok.success, true);

  answer = async () =>
    new Response('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', {
      status: 429,
    });
  const limited = await anthropic({ sender: {} }, "hello", "claude-sonnet-5", null, {
    usage: ref("translation", "renderer-op-0002"),
  });
  assert.equal(limited.code, "PROVIDER_RATE_LIMITED");

  answer = async () =>
    Response.json({
      model: "claude-sonnet-5",
      stop_reason: "max_tokens",
      content: [{ type: "text", text: "Cut" }],
      usage: { input_tokens: 50, output_tokens: 4096 },
    });
  const cut = await anthropic({ sender: {} }, "hello", "claude-sonnet-5", null, {
    requireCompleteOutput: true,
    usage: ref("cleanup", "renderer-op-0003"),
  });
  assert.equal(cut.success, false);

  // A 200 whose body isn't the reply (a proxy's page): the send is closed
  // failed, never left reading "unknown" after the request finished.
  answer = async () =>
    new Response("<html>captive portal</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  const broken = await anthropic({ sender: {} }, "hello", "claude-sonnet-5", null, {
    usage: ref("cleanup", "renderer-op-0004"),
  });
  assert.equal(broken.success, false);

  const rows = rowsSince(before);
  assert.deepEqual(
    rows.map((row) => [
      row.operation_id,
      row.feature,
      row.provider,
      row.transport,
      row.http_status ?? null,
      row.code ?? null,
      row.app_outcome ?? null,
    ]),
    [
      ["renderer-op-0001", "styles", "anthropic", "answered", 200, null, null],
      [
        "renderer-op-0002",
        "translation",
        "anthropic",
        "failed",
        429,
        "PROVIDER_RATE_LIMITED",
        null,
      ],
      ["renderer-op-0003", "cleanup", "anthropic", "answered", 200, "OUTPUT_TRUNCATED", "rejected"],
      ["renderer-op-0004", "cleanup", "anthropic", "failed", null, null, null],
    ]
  );
  assert.equal(usage.ledger.pendingCount(), 0, "no send left open");
  assert.deepEqual(
    [rows[0].input_tokens, rows[0].output_tokens, rows[0].cache_read_tokens, rows[0].model],
    [120, 9, 2000, "claude-sonnet-5"]
  );
  assert.ok(!JSON.stringify(rows).includes("sk-ant-test"));
});

test("OpenWhispr Cloud dictation: the upload's audio and model from its answer, under its client id", async () => {
  const before = usage.list().length;
  answer = async (url) => {
    assert.match(url, /\/api\/transcribe$/);
    return Response.json({ text: "hi", audioDurationMs: 4200, sttModel: "whisper-large-v3" });
  };
  const reply = await handlers.get("cloud-transcribe")(
    { sender: sender() },
    new Uint8Array(64).buffer,
    {}
  );
  assert.equal(reply.success, true);
  answer = async () => Response.json({ error: "Weekly Cloud word limit reached" }, { status: 429 });
  const limited = await handlers.get("cloud-transcribe")(
    { sender: sender() },
    new Uint8Array(64).buffer,
    {}
  );
  assert.equal(limited.success, false);

  const rows = rowsSince(before);
  assert.deepEqual(
    rows.map((row) => [
      row.feature,
      row.provider,
      row.connection_ref,
      row.transport,
      row.http_status,
      row.code ?? null,
    ]),
    [
      ["recognition", "openwhispr", "cloud", "answered", 200, null],
      ["recognition", "openwhispr", "cloud", "failed", 429, "PROVIDER_QUOTA_EXHAUSTED"],
    ]
  );
  assert.equal(rows[0].audio_ms, 4200);
  assert.equal(rows[0].model, "whisper-large-v3");
  assert.equal(rows[0].client_transcription_id, reply.clientTranscriptionId);
});

test("Cloud reasoning records its send under the renderer's operation", async () => {
  const before = usage.list().length;
  answer = async (url) => {
    assert.match(url, /\/api\/reason$/);
    return Response.json({ text: "Cleaned.", model: "gpt-oss-120b", provider: "groq" });
  };
  const reply = await handlers.get("cloud-reason")({ sender: sender() }, "hello", {
    usage: ref("cleanup", "renderer-op-0004"),
  });
  assert.equal(reply.success, true);
  const [row] = rowsSince(before);
  assert.deepEqual(
    [row.operation_id, row.feature, row.provider, row.transport, row.model],
    ["renderer-op-0004", "cleanup", "openwhispr", "answered", "gpt-oss-120b"]
  );
});

test("the Cloud agent stream: one row per request, its usage when reported; a stopped turn's is cancelled", async () => {
  const before = usage.list().length;
  const start = handlers.get("cloud-agent-stream-start");
  const encoder = new TextEncoder();
  answer = async (url) => {
    assert.match(url, /\/api\/agent\/stream$/);
    return new Response(
      [
        JSON.stringify({ type: "content", text: "Hi" }),
        JSON.stringify({ type: "done", usage: { inputTokens: 80, outputTokens: 6 } }),
      ].join("\n") + "\n",
      { status: 200 }
    );
  };
  const turn = { operationId: "turn-operation-01", feature: "assistant", attempt: 2 };
  await start({ sender: sender() }, "request-0001", [{ role: "user", content: "hi" }], {
    usage: turn,
  });

  // A request still streaming when the turn stops.
  answer = async (_url, init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: "content", text: "x" })}\n`));
          init.signal.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError"))
          );
        },
      }),
      { status: 200 }
    );
  const streaming = sender();
  const running = start({ sender: streaming }, "request-0002", [{ role: "user", content: "hi" }], {
    usage: { ...turn, attempt: 3 },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  handlers.get("cloud-agent-stream-cancel")({ sender: streaming }, "request-0002");
  await running;

  const rows = rowsSince(before);
  assert.deepEqual(
    rows.map((row) => [row.operation_id, row.attempt, row.feature, row.transport]),
    [
      ["turn-operation-01", 2, "assistant", "answered"],
      ["turn-operation-01", 3, "assistant", "cancelled"],
    ]
  );
  assert.deepEqual([rows[0].input_tokens, rows[0].output_tokens], [80, 6]);
});
