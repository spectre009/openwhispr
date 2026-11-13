const test = require("node:test");
const assert = require("node:assert/strict");

const {
  registerDictationTranscriptionIpc,
  runHistoryTranscriptionRequest,
  runTranscriptionRequest,
  transcriptionRequestFrom,
} = require("../../src/helpers/dictationTranscriptionRequest.js");
const { createCopilotReasoningHandler } = require("../../src/helpers/copilot/copilotIpc.js");
const { memoryUsageLedger } = require("./harness/usageLedgerMemory.js");
const { MODELS, runtimeWith } = require("./harness/copilotSdk");

// Insights › AI usage, main's producers: every send main makes is one row,
// where the request is made — batch speech-to-text (our deadline's retry and
// the rate-limit retries each a send; a cancel after sending is
// `cancelled`), History's Re-transcribe, and Copilot's session sends (its
// effort retry included, the reply our checks refuse marked rejected).
// Synthetic audio, text and ids only.

const abortError = () => new DOMException("The operation was aborted.", "AbortError");
const silent = (signal) =>
  new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(abortError())));
const jsonAnswer = (text) =>
  new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const rateLimited = () =>
  new Response(
    JSON.stringify({ error: { message: "Rate limit reached.", code: "rate_limit_exceeded" } }),
    {
      status: 429,
      headers: { "content-type": "application/json" },
    }
  );

function request() {
  return transcriptionRequestFrom({
    endpoint: "https://stt.example.com/v1/audio/transcriptions",
    headers: { Authorization: "Bearer test-key" },
    fields: [["model", "whisper-1"]],
    file: { bytes: new Uint8Array(64), name: "audio.wav", type: "audio/wav" },
    audioSeconds: 2,
    errorContext: { provider: "OpenAI", selfHosted: false, model: "whisper-1" },
  });
}

// Deadlines run for real (short); a rate-limit wait fires at once, or is held.
function run(answers, { usage, cancel, holdWaits = false, deadlines = [40, 60] } = {}) {
  let sends = 0;
  const held = [];
  return {
    held,
    promise: runTranscriptionRequest({
      request: request(),
      fetch: async (_url, init) => {
        sends += 1;
        const answer = answers[sends - 1];
        return answer ? answer(init) : silent(init.signal);
      },
      deadlineFor: ({ attempt }) => deadlines[attempt - 1],
      idleMs: 30,
      setTimer: (fn, ms) => {
        if (deadlines.includes(ms) || ms === 30) return setTimeout(fn, ms);
        if (holdWaits) {
          held.push(fn);
          return { held: fn };
        }
        return setTimeout(fn, 0);
      },
      clearTimer: (timer) => (timer?.held ? null : clearTimeout(timer)),
      random: () => 0,
      usage,
      ...(cancel ? { cancelSignal: cancel.signal } : {}),
    }),
  };
}

const speechOperation = (ledger) =>
  ledger.operation({
    feature: "recognition",
    provider: "openai",
    connectionRef: "provider:openai",
    model: "whisper-1",
    audioMs: 2000,
  });

const summary = (rows) =>
  rows.map((row) => [row.attempt, row.transport, row.http_status ?? null, row.code ?? null]);

test("our deadline's retry is a second send: a timeout row, then the answer", async () => {
  const { ledger, list } = memoryUsageLedger();
  const { promise } = run([(init) => silent(init.signal), () => jsonAnswer("hello")], {
    usage: speechOperation(ledger),
  });
  const answer = await promise;
  assert.equal(answer.attempts, 2);
  assert.deepEqual(summary(list()), [
    [1, "timeout", null, "PROVIDER_TIMEOUT"],
    [2, "answered", 200, null],
  ]);
  const [first, second] = list();
  assert.equal(first.operation_id, second.operation_id, "one operation");
  assert.equal(second.audio_ms, 2000);
  assert.equal(second.connection_ref, "provider:openai");
});

test("each rate-limited send is a row, and so is the send that got past it", async () => {
  const { ledger, list } = memoryUsageLedger();
  const { promise } = run([rateLimited, rateLimited, () => jsonAnswer("after")], {
    usage: speechOperation(ledger),
  });
  const answer = await promise;
  assert.equal(answer.attempts, 3);
  assert.deepEqual(summary(list()), [
    [1, "failed", 429, "PROVIDER_RATE_LIMITED"],
    [2, "failed", 429, "PROVIDER_RATE_LIMITED"],
    [3, "answered", 200, null],
  ]);

  // Three 429s: the third is the answer, still one row per send.
  const third = memoryUsageLedger();
  await run([rateLimited, rateLimited, rateLimited], { usage: speechOperation(third.ledger) })
    .promise;
  assert.equal(third.list().length, 3);
  assert.ok(third.list().every((row) => row.code === "PROVIDER_RATE_LIMITED"));
});

test("a cancel after sending is cancelled (billing unknown); a cancel while waiting sends nothing more", async () => {
  const sending = memoryUsageLedger();
  const cancel = new AbortController();
  const { promise } = run([], {
    usage: speechOperation(sending.ledger),
    cancel,
    deadlines: [5000],
  });
  setTimeout(() => cancel.abort(), 10);
  assert.deepEqual(await promise, { cancelled: true });
  assert.deepEqual(summary(sending.list()), [[1, "cancelled", null, null]]);

  const waiting = memoryUsageLedger();
  const later = new AbortController();
  const held = run([rateLimited], {
    usage: speechOperation(waiting.ledger),
    cancel: later,
    holdWaits: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  later.abort();
  assert.deepEqual(await held.promise, { cancelled: true });
  assert.deepEqual(summary(waiting.list()), [[1, "failed", 429, "PROVIDER_RATE_LIMITED"]]);
});

test("a network failure is a failed send with its classified code", async () => {
  const { ledger, list } = memoryUsageLedger();
  const { promise } = run(
    [
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
    { usage: speechOperation(ledger) }
  );
  await assert.rejects(promise);
  assert.deepEqual(summary(list()), [[1, "failed", null, "PROVIDER_UNREACHABLE"]]);
});

test("live dictation's IPC records under the window's description and its connection tag", async () => {
  const { ledger, list } = memoryUsageLedger();
  const handlers = new Map();
  registerDictationTranscriptionIpc({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: () => {} },
    getPool: () => ({ fetch: async () => jsonAnswer("hi"), closeAllConnections: async () => {} }),
    logger: null,
    usage: ledger,
  });
  const sender = { id: 1, once: () => {}, removeListener: () => {} };
  const reply = await handlers.get("dictation-transcription-request")(
    { sender },
    {
      endpoint:
        "https://westus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
      headers: { "Ocp-Apim-Subscription-Key": "azure-key" },
      fields: [["definition", "{}"]],
      audioPart: "audio",
      file: { bytes: new Uint8Array(32), name: "audio.wav", type: "audio/wav" },
      audioSeconds: 3.5,
      errorContext: {
        provider: "Azure Speech",
        providerId: "azure-speech",
        model: "MAI-Transcribe-2",
      },
      outcome: {
        descriptorId: "provider:azure-speech",
        slot: "AZURE_SPEECH_API_KEY",
        feature: "recognition",
      },
      usage: { provider: "azure-speech", model: "MAI-Transcribe-2" },
    }
  );
  assert.equal(reply.success, true);
  const [row] = list();
  assert.deepEqual(
    [row.feature, row.provider, row.connection_ref, row.model, row.audio_ms, row.transport],
    ["recognition", "azure-speech", "provider:azure-speech", "MAI-Transcribe-2", 3500, "answered"]
  );
  assert.equal(row.credential_generation, 0);
  assert.ok(!JSON.stringify(list()).includes("azure-key"));
});

test("History's Re-transcribe records each send on its row", async () => {
  const { ledger, list } = memoryUsageLedger();
  await runHistoryTranscriptionRequest({
    request: request(),
    getPool: () => ({
      fetch: async () => jsonAnswer("again"),
      closeAllConnections: async () => {},
    }),
    logger: null,
    usage: ledger.operation({
      feature: "retranscribe",
      provider: "openai",
      correlation: { transcriptionId: 77 },
    }),
  });
  assert.deepEqual(
    list().map((row) => [row.feature, row.transcription_id, row.transport]),
    [["retranscribe", 77, "answered"]]
  );
});

// ── Copilot ──────────────────────────────────────────────────────────────────

const HAIKU = "claude-haiku-5.5";

function staleEffort() {
  const clock = { now: 0 };
  const state = { lowGone: false };
  const efforts = (list) =>
    MODELS.map((model) =>
      model.id === HAIKU ? { ...model, supportedReasoningEfforts: list } : model
    );
  const { runtime } = runtimeWith(
    {
      clock,
      list: async (call) => (call === 1 ? efforts(["low", "medium"]) : efforts(["medium"])),
      send: (session) => {
        if (state.lowGone && session.config.reasoningEffort === "low") {
          session.emit("session.error", {
            errorType: "query",
            statusCode: 400,
            message: "Unsupported value: 'reasoning_effort'",
            providerErrorParam: "reasoning_effort",
          });
          throw new Error("Unsupported value");
        }
        session.emit("assistant.usage", {
          model: HAIKU,
          finishReason: "stop",
          inputTokens: 1500,
          outputTokens: 30,
          cacheReadTokens: 1200,
          cacheWriteTokens: 0,
        });
        return { data: { content: "Cleaned." } };
      },
    },
    { now: () => clock.now, modelsTtlMs: 1000 }
  );
  runtime.setToken("gho_token123456");
  return { runtime, clock, state };
}

test("Copilot: each session send is a row, the effort retry's included, with its usage", async () => {
  const { runtime, clock, state } = staleEffort();
  const ask = (usage) =>
    runtime.complete({ model: HAIKU, system: "s", user: "u", disableThinking: true, usage });
  const { ledger, list } = memoryUsageLedger();
  await ask(
    ledger.operation({ feature: "cleanup", provider: "copilot", connectionRef: "copilot" })
  );
  state.lowGone = true;
  clock.now += 5000;
  const retried = await ask(
    ledger.operation({ feature: "cleanup", provider: "copilot", connectionRef: "copilot" })
  );
  assert.equal(retried.timings.effortRetried, true);
  const rows = list();
  assert.equal(rows.length, 3, "one send, then a refused send and its retry");
  assert.deepEqual(
    rows.slice(1).map((row) => [row.attempt, row.transport, row.code ?? null]),
    [
      [1, "failed", "COPILOT_SDK_ERROR"],
      [2, "answered", null],
    ]
  );
  assert.equal(rows[2].input_tokens, 1500);
  assert.equal(rows[2].cache_read_tokens, 1200);
  assert.equal(rows[2].model, HAIKU);
  assert.equal(rows[1].operation_id, rows[2].operation_id);
});

test("Copilot's IPC records under the renderer's operation and marks a reply its checks refuse", async () => {
  const { ledger, list } = memoryUsageLedger();
  let text = "";
  const handler = createCopilotReasoningHandler({
    runtime: {
      complete: async ({ usage }) => {
        usage.begin({ model: HAIKU }).answered({ tokens: { input: 10, output: 0 } });
        return { text, timings: {}, usage: {} };
      },
    },
    auth: { reportTokenRejected: () => {} },
    usage: ledger,
  });
  const reply = await handler({}, "u", HAIKU, null, {
    inferenceScope: "dictationCleanup",
    usage: { operationId: "renderer-operation-1", feature: "styles" },
  });
  assert.equal(reply.success, false);
  const [row] = list();
  assert.deepEqual(
    [row.operation_id, row.feature, row.transport, row.app_outcome, row.code],
    ["renderer-operation-1", "styles", "answered", "rejected", "OUTPUT_EMPTY"]
  );

  // Without a ledger (or a ref) nothing changes in what the runtime is asked.
  const calls = [];
  const plain = createCopilotReasoningHandler({
    runtime: {
      complete: async (args) => {
        calls.push(args);
        return { text: "ok", timings: {}, usage: {} };
      },
    },
    auth: { reportTokenRejected: () => {} },
  });
  await plain({}, "u", HAIKU, null, { inferenceScope: "dictationCleanup" });
  assert.equal("usage" in calls[0], false);
});
