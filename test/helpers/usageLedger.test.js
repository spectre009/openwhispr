const test = require("node:test");
const assert = require("node:assert/strict");

const { createUsageLedger } = require("../../src/helpers/usageLedger.js");
const { memoryUsageStore } = require("./harness/usageLedgerMemory.js");
const {
  sanitizeUsageModel,
  tokensFromAiSdkUsage,
  tokensFromAnthropicUsage,
  tokensFromGeminiUsage,
  tokensFromOpenAiUsage,
  usageTransportOfError,
} = require("../../src/helpers/usageLedgerShared.js");

// Insights › AI usage, main's collector over an in-memory store with the
// table's semantics (begin never overwrites, finish only updates an observed
// row, settle marks the operation's last answered send): validation, one row
// per attempt id, the account captured at dispatch, unknown until finished,
// fencing after a clear, and never a throw into a request. Synthetic ids only.

const memoryStore = memoryUsageStore;

function ledgerWith(options = {}) {
  const store = options.store ?? memoryStore();
  let owner = options.owner ?? "account:acct-a";
  let clock = options.now ?? 1_700_000_000_000;
  const emitted = [];
  const ledger = createUsageLedger({
    store,
    getOwner: () => owner,
    now: () => clock,
    emit: () => emitted.push(clock),
    setTimer: (fn) => ({ fn }),
    clearTimer: () => {},
    ...options.ledger,
  });
  return {
    ledger,
    store,
    emitted,
    setOwner: (next) => {
      owner = next;
    },
    tick: (ms) => {
      clock += ms;
    },
  };
}

const ATTEMPT = "attempt-0001-aaaa";
const OPERATION = "operation-0001-bbbb";

test("begin writes a row at dispatch that reads unknown until it finishes", () => {
  const { ledger, store } = ledgerWith();
  const id = ledger.begin({
    attemptId: ATTEMPT,
    operationId: OPERATION,
    attempt: 2,
    feature: "cleanup",
    provider: "openai",
    connectionRef: "provider:openai",
    model: "gpt-5-mini",
    correlation: { transcriptionId: 42, turnRef: "turn-1" },
  });
  assert.equal(id, ATTEMPT);
  const row = store.rows.get(ATTEMPT);
  assert.equal(row.transport, "unknown");
  assert.equal(row.finished_at_ms, undefined);
  assert.equal(row.operation_id, OPERATION);
  assert.equal(row.attempt, 2);
  assert.equal(row.account_id, "acct-a");
  assert.equal(row.provider, "openai");
  assert.equal(row.transcription_id, 42);
  assert.equal(row.turn_ref, "turn-1");
  assert.equal(ledger.pendingCount(), 1);
});

test("begin and finish are idempotent by attempt id: one row, merged", () => {
  const { ledger, store } = ledgerWith();
  const input = { attemptId: ATTEMPT, feature: "chat", provider: "groq", model: "llama-4" };
  assert.equal(ledger.begin(input), ATTEMPT);
  assert.equal(ledger.begin({ ...input, model: "other-model" }), ATTEMPT);
  assert.equal(store.rows.size, 1);
  assert.equal(store.rows.get(ATTEMPT).model, "llama-4", "a repeated begin never overwrites");

  assert.equal(
    ledger.finish(ATTEMPT, {
      transport: "answered",
      httpStatus: 200,
      tokens: { input: 120, output: 30 },
    }),
    true
  );
  // A late, repeated finish only fills what's given; still one row.
  ledger.finish(ATTEMPT, { transport: "answered", tokens: { reasoning: 8 } });
  const row = store.rows.get(ATTEMPT);
  assert.equal(store.rows.size, 1);
  assert.deepEqual(
    [row.transport, row.http_status, row.input_tokens, row.output_tokens, row.reasoning_tokens],
    ["answered", 200, 120, 30, 8]
  );
  assert.ok(Number.isFinite(row.finished_at_ms));
});

test("validation: local models and unknown features are refused; ids, models and codes are cleaned", () => {
  const { ledger, store } = ledgerWith();
  assert.equal(ledger.begin({ feature: "cleanup", provider: "local" }), null);
  assert.equal(ledger.begin({ feature: "cleanup", provider: "local-whisper" }), null);
  assert.equal(ledger.begin({ feature: "summaries", provider: "openai" }), null);
  assert.equal(ledger.begin(null), null);
  assert.equal(ledger.begin("cleanup"), null);
  assert.equal(store.rows.size, 0);

  const id = ledger.begin({
    attemptId: "bad id with spaces",
    operationId: "x",
    feature: "recognition",
    provider: "mystery-cloud",
    // A URL-shaped model is dropped; the row is kept.
    model: "https://api.example.com/v1/models/whisper",
    connectionRef: "https://api.example.com/v1",
    audioMs: -5,
  });
  assert.ok(id && id !== "bad id with spaces", "a fresh attempt id");
  const row = store.rows.get(id);
  assert.equal(row.operation_id, id, "an invalid operation id groups the attempt alone");
  assert.equal(row.provider, "other");
  assert.equal(row.model, null);
  assert.equal(row.connection_ref, "provider:other", "never a URL");
  assert.equal(row.audio_ms, null);

  // A message is never a code, and a finish that isn't one is refused.
  assert.equal(ledger.finish(id, { transport: "exploded" }), false);
  assert.equal(ledger.finish(id, { transport: "unknown" }), false);
  ledger.finish(id, {
    transport: "failed",
    httpStatus: 429,
    code: "Rate limit reached for gpt-4o in organization org-123",
    model: "api.example.com/v1",
  });
  assert.equal(row.code, undefined);
  assert.equal(row.model, null);
  assert.equal(row.http_status, 429);

  for (const model of ["gpt-4o-transcribe", "claude-haiku-5.5", "meta-llama/llama-3.1-8b"]) {
    assert.equal(sanitizeUsageModel(model), model);
  }
  for (const model of ["http://10.0.0.5:8000/v1", "localhost:11434", "api.openai.com/v1"]) {
    assert.equal(sanitizeUsageModel(model), null, model);
  }
});

test("the account is the one the request was dispatched under", () => {
  const { ledger, store, setOwner } = ledgerWith({ owner: "account:acct-a" });
  ledger.begin({ attemptId: ATTEMPT, feature: "recognition", provider: "azure-speech" });
  setOwner("account:acct-b");
  ledger.finish(ATTEMPT, { transport: "answered", httpStatus: 200 });
  assert.equal(store.rows.get(ATTEMPT).account_id, "acct-a");

  setOwner("signed-out");
  const signedOut = ledger.begin({ feature: "cleanup", provider: "copilot" });
  assert.equal(store.rows.get(signedOut).account_id, null);
});

test("a finish after a clear never brings the row back", () => {
  const { ledger, store } = ledgerWith();
  ledger.begin({ attemptId: ATTEMPT, feature: "cleanup", provider: "openai" });
  store.clear();
  assert.equal(ledger.finish(ATTEMPT, { transport: "answered", httpStatus: 200 }), false);
  assert.equal(store.rows.size, 0);
});

test("a start the store couldn't write is written whole at finish, unless a clear came between", () => {
  const store = memoryStore();
  const insert = store.insertRow;
  let busy = true;
  store.insertRow = (row) => {
    if (busy) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    return insert(row);
  };
  const { ledger } = ledgerWith({ store });
  ledger.begin({ attemptId: ATTEMPT, feature: "translation", provider: "gemini" });
  ledger.begin({ attemptId: "attempt-0002-cccc", feature: "translation", provider: "gemini" });
  busy = false;
  assert.equal(ledger.finish(ATTEMPT, { transport: "answered", httpStatus: 200 }), true);
  assert.equal(store.rows.get(ATTEMPT).transport, "answered");
  assert.equal(store.rows.get(ATTEMPT).feature, "translation");

  store.clear();
  assert.equal(ledger.finish("attempt-0002-cccc", { transport: "answered" }), false);
  assert.equal(store.rows.has("attempt-0002-cccc"), false);
});

test("never throws into a request, whatever the store or the input", () => {
  const broken = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error("database closed");
      },
    }
  );
  const warnings = [];
  const ledger = createUsageLedger({
    store: broken,
    getOwner: () => {
      throw new Error("no owner");
    },
    logger: { warn: (message, meta) => warnings.push({ message, meta }) },
    emit: () => {
      throw new Error("window gone");
    },
  });
  let id;
  assert.doesNotThrow(() => {
    id = ledger.begin({ feature: "chat", provider: "openai" });
  });
  assert.equal(typeof id, "string");
  assert.doesNotThrow(() => ledger.finish(id, { transport: "answered" }));
  assert.doesNotThrow(() => ledger.finish(undefined, undefined));
  assert.doesNotThrow(() => ledger.settle(id, { appOutcome: "rejected" }));
  assert.doesNotThrow(() => ledger.noteSecretsChanged({ names: ["OPENAI_API_KEY"], all: true }));
  const op = ledger.operation({ feature: "recognition", provider: "openai" });
  assert.doesNotThrow(() => op.begin().failed(new Error("boom")));
  assert.ok(warnings.every((entry) => !JSON.stringify(entry).includes("database closed")));
});

test("operations number their sends; a renderer's ref supplies the operation and its feature", () => {
  const { ledger, store } = ledgerWith();
  const op = ledger.operation(
    { feature: "cleanup", provider: "copilot", connectionRef: "copilot" },
    {
      operationId: OPERATION,
      feature: "styles",
      correlation: { conversationId: 7 },
    }
  );
  const first = op.begin({ model: "claude-haiku-5.5" });
  first.failed(Object.assign(new Error("x"), { code: "COPILOT_SDK_ERROR" }));
  const second = op.begin({ model: "claude-haiku-5.5" });
  second.answered({ tokens: { input: 900, output: 25, cacheRead: 600 } });
  second.answered({ tokens: { input: 1 } });
  const rows = [...store.rows.values()].sort((a, b) => a.attempt - b.attempt);
  assert.deepEqual(
    rows.map((row) => [row.operation_id, row.attempt, row.feature, row.transport, row.code]),
    [
      [OPERATION, 1, "styles", "failed", "COPILOT_SDK_ERROR"],
      [OPERATION, 2, "styles", "answered", undefined],
    ]
  );
  assert.equal(rows[1].input_tokens, 900, "a handle finishes once");
  assert.equal(rows[1].cache_read_tokens, 600);
  assert.equal(rows[0].conversation_id, 7);

  op.settle({ appOutcome: "rejected", code: "OUTPUT_TRUNCATED" });
  assert.equal(rows[1].app_outcome, "rejected");
  assert.equal(rows[1].code, "OUTPUT_TRUNCATED");

  // The Cloud agent's steps say which send they are.
  const step = ledger.operation(
    { feature: "chat", provider: "openwhispr" },
    { operationId: "turn-operation-0001", feature: "assistant", attempt: 3 }
  );
  step.begin().answered({ httpStatus: 200 });
  const stepRow = [...store.rows.values()].find(
    (row) => row.operation_id === "turn-operation-0001"
  );
  assert.equal(stepRow.attempt, 3);
  assert.equal(stepRow.feature, "assistant");
});

test("a send's timings: upload, headers and the provider's own time, bounded; a stall's code", () => {
  const { ledger, store } = ledgerWith();
  const op = ledger.operation({ feature: "recognition", provider: "azure-speech" });
  op.begin().finish({ transport: "timeout", code: "STALLED", uploadMs: null, headersMs: null });
  op.begin().answered({ httpStatus: 200, uploadMs: 412.4, headersMs: 1180, serverMs: 655 });
  op.begin().answered({
    httpStatus: 200,
    uploadMs: -5,
    headersMs: "900",
    serverMs: 3 * 24 * 60 * 60 * 1000,
  });
  const rows = [...store.rows.values()].sort((a, b) => a.attempt - b.attempt);
  assert.deepEqual(
    rows.map((row) => [row.transport, row.code ?? null]),
    [
      ["timeout", "STALLED"],
      ["answered", null],
      ["answered", null],
    ]
  );
  assert.equal(rows[0].upload_ms, undefined, "unknown stays unknown");
  assert.deepEqual([rows[1].upload_ms, rows[1].headers_ms, rows[1].server_ms], [412, 1180, 655]);
  assert.deepEqual(
    [rows[2].upload_ms, rows[2].headers_ms, rows[2].server_ms],
    [undefined, undefined, 24 * 60 * 60 * 1000],
    "never negative or text; at most a day"
  );
});

test("which key a request ran on is a generation of its slot, never the key", () => {
  const { ledger, store } = ledgerWith();
  const before = ledger.begin({
    feature: "cleanup",
    provider: "openai",
    connectionRef: "provider:openai",
  });
  ledger.noteSecretsChanged({ names: ["OPENAI_API_KEY"] });
  const after = ledger.begin({
    feature: "cleanup",
    provider: "openai",
    connectionRef: "provider:openai",
  });
  const custom = ledger.begin({
    feature: "cleanup",
    provider: "custom",
    connectionRef: "endpoint:0a1b2c3d",
    slot: "CUSTOM_CLEANUP_API_KEY",
  });
  assert.equal(store.rows.get(before).credential_generation, 0);
  assert.equal(store.rows.get(after).credential_generation, 1);
  assert.equal(store.rows.get(custom).credential_generation, 0);
  assert.equal(store.rows.get(custom).connection_ref, "endpoint:0a1b2c3d");

  // Reset app data: nothing recorded stays, and pending finishes are fenced.
  ledger.noteSecretsChanged({ names: [], all: true });
  assert.equal(store.rows.size, 0);
  assert.equal(ledger.finish(after, { transport: "answered" }), false);
});

test("writes broadcast at most once per interval", () => {
  const timers = [];
  const { ledger, emitted, tick } = ledgerWith({
    ledger: { setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.at(-1) },
  });
  ledger.begin({ feature: "chat", provider: "openai" });
  ledger.begin({ feature: "chat", provider: "openai" });
  ledger.begin({ feature: "chat", provider: "openai" });
  assert.equal(emitted.length, 1, "the first write at once");
  assert.equal(timers.length, 1, "the rest share one trailing broadcast");
  tick(2000);
  timers[0].fn();
  assert.equal(emitted.length, 2);
});

test("tokens are the provider's own numbers, by provider", () => {
  assert.deepEqual(
    tokensFromOpenAiUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 64 },
      completion_tokens_details: { reasoning_tokens: 5 },
    }),
    { input: 100, output: 20, cacheRead: 64, cacheWrite: null, reasoning: 5 }
  );
  assert.deepEqual(tokensFromOpenAiUsage({ input_tokens: 7, output_tokens: 3 }), {
    input: 7,
    output: 3,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
  });
  assert.deepEqual(
    tokensFromGeminiUsage({ promptTokenCount: 50, candidatesTokenCount: 9, thoughtsTokenCount: 4 }),
    { input: 50, output: 9, cacheRead: null, cacheWrite: null, reasoning: 4 }
  );
  assert.deepEqual(
    tokensFromAnthropicUsage({
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 40,
    }),
    { input: 10, output: 2, cacheRead: 300, cacheWrite: 40, reasoning: null }
  );
  assert.deepEqual(
    tokensFromAiSdkUsage({
      inputTokens: { total: 400, noCache: 100, cacheRead: 300, cacheWrite: undefined },
      outputTokens: { total: 50, text: 40, reasoning: 10 },
    }),
    { input: 400, output: 50, cacheRead: 300, cacheWrite: null, reasoning: 10 }
  );
  assert.equal(tokensFromOpenAiUsage({ prompt_tokens: "12" }), null, "numbers only");
  assert.equal(tokensFromOpenAiUsage(null), null);
  assert.equal(usageTransportOfError({ code: "PROVIDER_TIMEOUT" }), "timeout");
  assert.equal(usageTransportOfError({ name: "AbortError" }), "cancelled");
  assert.equal(usageTransportOfError({ code: "REASON_CANCELLED" }), "cancelled");
  assert.equal(usageTransportOfError(new Error("socket hang up")), "failed");
});
