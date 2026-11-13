const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Insights › AI usage, the renderer's producers (utils/usageLedger.ts):
// processText records each send it makes itself (a retry's included) with
// the reply's tokens, and what our checks made of the reply — a reply the
// cleanup check refuses is still an answered send, marked rejected. A request
// main sends (Anthropic, Copilot, OpenWhispr Cloud) carries the operation's
// ref and is never begun here, so nothing is counted twice. Chat and the
// assistant: one row per model call of a turn (every tool step, the
// claim-check rerun, the answer at the cap), a stopped turn's call cancelled;
// the Cloud agent's steps and look_at_screen carry refs main records. Local
// models count nothing. Synthetic text only.

const PROMPT_TEXT = "please send the quarterly report to the whole team today";

async function load(t, electronAPI = {}) {
  const usage = { begins: [], finishes: [], settles: [] };
  installBrowserGlobals(t, {
    initialStorage: { _llmScopeKeysMigrated: "1", uiLanguage: "en", isSignedIn: "true" },
    window: {
      electronAPI: {
        usageAttemptBegin: (input) => usage.begins.push(input),
        usageAttemptFinish: (attemptId, patch) => usage.finishes.push({ attemptId, ...patch }),
        usageOperationSettle: (operationId, settlement) =>
          usage.settles.push({ operationId, ...settlement }),
        ...electronAPI,
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-usage-ledger-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.10.0", policy: null });
  t.after(() => service.destroy());
  // Reports go out in order, through a promise chain: let it drain.
  const drain = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { service, usage, vite, drain };
}

function mockFetch(t, responses) {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    return typeof next === "function" ? next(url, init) : next;
  };
  return calls;
}

const chatAnswer = (content, usage) =>
  new Response(
    JSON.stringify({
      model: "llama-3.3-70b",
      choices: [{ message: { content }, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

const LAN = { lanUrl: "http://127.0.0.1:11434/v1", inferenceScope: "dictationCleanup" };

test("processText: one row per send with its tokens, accepted; the cleanup check's refusal is rejected", async (t) => {
  const { service, usage, drain } = await load(t);
  mockFetch(t, [
    chatAnswer("Cleaned up.", {
      prompt_tokens: 120,
      completion_tokens: 8,
      prompt_tokens_details: { cached_tokens: 64 },
    }),
    chatAnswer(`${PROMPT_TEXT}\n\n${PROMPT_TEXT}`, { prompt_tokens: 120, completion_tokens: 30 }),
  ]);
  assert.equal(await service.processText(PROMPT_TEXT, "llama-3.3-70b", null, LAN), "Cleaned up.");
  await assert.rejects(
    service.processText(PROMPT_TEXT, "llama-3.3-70b", null, LAN),
    (error) => error.code === "CLEANUP_OUTPUT_INVALID"
  );
  await drain();
  assert.equal(usage.begins.length, 2);
  const [first, second] = usage.begins;
  assert.deepEqual(
    [first.feature, first.provider, first.attempt, first.model],
    ["cleanup", "self-hosted", 1, "llama-3.3-70b"]
  );
  assert.match(first.connectionRef, /^selfHosted:[0-9a-f]{8}$/, "a hash, never the URL");
  assert.notEqual(first.operationId, second.operationId);
  assert.deepEqual(
    usage.finishes.map((finish) => [
      finish.transport,
      finish.httpStatus,
      finish.appOutcome,
      finish.code ?? null,
    ]),
    [
      ["answered", 200, "accepted", null],
      ["answered", 200, "rejected", "CLEANUP_OUTPUT_INVALID"],
    ]
  );
  assert.deepEqual(usage.finishes[0].tokens, {
    input: 120,
    output: 8,
    cacheRead: 64,
    cacheWrite: null,
    reasoning: null,
  });
  assert.deepEqual(usage.settles, []);
  assert.ok(!JSON.stringify(usage).includes(PROMPT_TEXT), "never the text");
  assert.ok(!JSON.stringify(usage).includes("127.0.0.1"), "never the URL");
});

test("processText: a retry inside the handler is its own send under the same operation", async (t) => {
  const { service, usage, drain } = await load(t);
  mockFetch(t, [new Response('{"error":"overloaded"}', { status: 503 }), chatAnswer("Fixed it.")]);
  await service.processText("fix this", "llama-3.3-70b", null, {
    ...LAN,
    usageFeature: "promptStudio",
    usageCorrelation: { transcriptionId: 12 },
  });
  await drain();
  assert.deepEqual(
    usage.begins.map((begin) => [begin.attempt, begin.feature, begin.correlation?.transcriptionId]),
    [
      [1, "promptStudio", 12],
      [2, "promptStudio", 12],
    ]
  );
  assert.equal(usage.begins[0].operationId, usage.begins[1].operationId);
  assert.deepEqual(
    usage.finishes.map((finish) => [finish.transport, finish.httpStatus, finish.code ?? null]),
    [
      ["failed", 503, "PROVIDER_UNAVAILABLE"],
      ["answered", 200, null],
    ]
  );
});

test("processText: a cancel after sending is recorded as cancelled", async (t) => {
  const { service, usage, drain } = await load(t);
  mockFetch(t, [
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        )
      ),
  ]);
  const pending = service.processText("clean", "llama-3.3-70b", null, LAN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  service.cancelAllRequests();
  await assert.rejects(pending);
  await drain();
  assert.equal(usage.begins.length, 1);
  assert.equal(usage.finishes[0].transport, "cancelled");
});

test("a request main sends carries the operation's ref, is never begun here, and is settled", async (t) => {
  const configs = [];
  let reply = "Styled.";
  const { service, usage, drain } = await load(t, {
    processAnthropicReasoning: async (_text, _model, _agent, config) => {
      configs.push(config);
      return { success: true, text: reply };
    },
  });
  await service.processText(PROMPT_TEXT, "claude-sonnet-4-5", null, {
    provider: "anthropic",
    inferenceScope: "dictationCleanup",
    systemPrompt: "Restyle it.",
    connectionFeature: "styles",
  });
  reply = `${PROMPT_TEXT}\n\n${PROMPT_TEXT}`;
  await assert.rejects(
    service.processText(PROMPT_TEXT, "claude-sonnet-4-5", null, {
      provider: "anthropic",
      inferenceScope: "dictationCleanup",
    })
  );
  await drain();
  assert.deepEqual(usage.begins, [], "main records the send: no second row");
  assert.deepEqual(
    configs.map((config) => [typeof config.usage.operationId, config.usage.feature]),
    [
      ["string", "styles"],
      ["string", "cleanup"],
    ]
  );
  assert.deepEqual(
    usage.settles.map((settle) => [settle.operationId, settle.appOutcome, settle.code ?? null]),
    [
      [configs[0].usage.operationId, "accepted", null],
      [configs[1].usage.operationId, "rejected", "CLEANUP_OUTPUT_INVALID"],
    ]
  );
  for (const config of configs) {
    assert.equal(config.usageFeature, undefined);
    assert.equal(config.usageCorrelation, undefined);
  }
});

test("a local model counts nothing", async (t) => {
  const { service, usage, drain } = await load(t, {
    processLocalReasoning: async () => ({ success: true, text: "Local." }),
  });
  await service
    .processText("clean", "qwen3-4b", null, {
      provider: "local",
      inferenceScope: "dictationCleanup",
    })
    .catch(() => {});
  await drain();
  assert.deepEqual(usage.begins, []);
  assert.deepEqual(usage.settles, []);
});

// ── Chat and the assistant ───────────────────────────────────────────────────

function groqChunk(delta, finishReason = null, extra = {}) {
  return {
    id: "chatcmpl-usage",
    object: "chat.completion.chunk",
    created: 1,
    model: "openai/gpt-oss-120b",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  };
}

const sse = (...chunks) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );

const toolCall = (id) =>
  groqChunk({
    tool_calls: [{ index: 0, id, type: "function", function: { name: "lookup", arguments: "{}" } }],
  });
const reported = (prompt, completion) =>
  groqChunk({}, null, {
    x_groq: { usage: { prompt_tokens: prompt, completion_tokens: completion } },
  });

async function lookupTool(vite) {
  const { ToolRegistry } = await vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
  const registry = new ToolRegistry();
  registry.register({
    name: "lookup",
    description: "Look something up",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    execute: async () => ({ success: true, data: "ok", displayText: "" }),
  });
  return registry.toAISDKFormat();
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const TURN = { conversationId: 9, turnRef: "0b8f5c1e-1111-4a2b-9c3d-000000000001" };

test("a chat turn: one row per model call — tool steps, the claim-check rerun — with each call's usage", async (t) => {
  const { service, usage, vite, drain } = await load(t, { getGroqKey: async () => "gsk_test" });
  mockFetch(t, [
    () => sse(toolCall("c1"), groqChunk({}, "tool_calls"), reported(300, 12)),
    () =>
      sse(groqChunk({ content: "Done! I've sent it." }), groqChunk({}, "stop"), reported(340, 9)),
    () => sse(groqChunk({ content: "Not sent yet." }), groqChunk({}, "stop"), reported(360, 5)),
  ]);
  await collect(
    service.processTextStreamingAI(
      [{ role: "user", content: "Email Gabe" }],
      "openai/gpt-oss-120b",
      "groq",
      {
        systemPrompt: "Answer.",
        inferenceScope: "chatIntelligence",
        usageCorrelation: TURN,
        isUnbackedClaim: (text) => /I've sent/.test(text),
      },
      await lookupTool(vite)
    )
  );
  await drain();
  assert.equal(usage.begins.length, 3, "the tool step, the claimed answer and its rerun");
  assert.ok(usage.begins.every((begin) => begin.operationId === usage.begins[0].operationId));
  assert.deepEqual(
    usage.begins.map((begin) => [begin.attempt, begin.feature, begin.provider]),
    [
      [1, "chat", "groq"],
      [2, "chat", "groq"],
      [3, "chat", "groq"],
    ]
  );
  assert.deepEqual(usage.begins[0].correlation, TURN);
  assert.deepEqual(
    usage.finishes.map((finish) => [finish.transport, finish.tokens?.input, finish.tokens?.output]),
    [
      ["answered", 300, 12],
      ["answered", 340, 9],
      ["answered", 360, 5],
    ]
  );
  assert.ok(usage.finishes.every((finish) => finish.appOutcome === undefined));
});

test("a turn at the step cap: every tool step and the answer at the cap is a row", async (t) => {
  const STEP_CAP = 20;
  const { service, usage, vite, drain } = await load(t, { getGroqKey: async () => "gsk_test" });
  mockFetch(t, [
    ...Array.from(
      { length: STEP_CAP },
      (_, i) => () => sse(toolCall(`c${i}`), groqChunk({}, "tool_calls"))
    ),
    () => sse(groqChunk({ content: "Here's what I found." }), groqChunk({}, "stop")),
  ]);
  const chunks = await collect(
    service.processTextStreamingAI(
      [{ role: "user", content: "Look it all up" }],
      "openai/gpt-oss-120b",
      "groq",
      { systemPrompt: "Answer.", inferenceScope: "dictationAgent" },
      await lookupTool(vite)
    )
  );
  assert.deepEqual(chunks.at(-1), { type: "done", finishReason: "tool-calls" });
  await drain();
  assert.equal(usage.begins.length, STEP_CAP + 1);
  assert.equal(usage.finishes.length, STEP_CAP + 1);
  assert.ok(usage.begins.every((begin) => begin.feature === "assistant"));
  assert.ok(usage.finishes.every((finish) => finish.transport === "answered"));
});

test("a stopped turn's call in flight is cancelled after it was sent", async (t) => {
  const { service, usage, drain } = await load(t, { getGroqKey: async () => "gsk_test" });
  const encoder = new TextEncoder();
  mockFetch(t, [
    (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(groqChunk({ content: "Partial" }))}\n\n`)
            );
            init.signal.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError"))
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      ),
  ]);
  const stop = new AbortController();
  const stream = service.processTextStreamingAI(
    [{ role: "user", content: "Tell me a long story" }],
    "openai/gpt-oss-120b",
    "groq",
    { systemPrompt: "Answer.", inferenceScope: "chatIntelligence" },
    undefined,
    stop.signal
  );
  const first = await stream.next();
  assert.equal(first.value.type, "content");
  stop.abort();
  await collect(stream);
  await drain();
  assert.equal(usage.begins.length, 1);
  assert.equal(usage.finishes.length, 1);
  assert.equal(usage.finishes[0].transport, "cancelled");
});

test("a stopped self-hosted reply (the raw stream) is cancelled after it was sent, not answered", async (t) => {
  const { service, usage, drain } = await load(t);
  const encoder = new TextEncoder();
  mockFetch(t, [
    (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial" } }] })}\n\n`
              )
            );
            init.signal.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError"))
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      ),
  ]);
  const stop = new AbortController();
  const stream = service.processTextStreamingAI(
    [{ role: "user", content: "Tell me a long story" }],
    "llama-3.3-70b",
    "openai",
    {
      systemPrompt: "Answer.",
      lanUrl: "http://127.0.0.1:11434/v1",
      inferenceScope: "chatIntelligence",
    },
    undefined,
    stop.signal
  );
  const first = await stream.next();
  assert.equal(first.value.type, "content");
  stop.abort();
  await collect(stream);
  await drain();
  assert.equal(usage.begins.length, 1);
  assert.equal(usage.begins[0].provider, "self-hosted");
  assert.equal(usage.begins[0].feature, "chat");
  assert.equal(usage.finishes.length, 1);
  assert.equal(usage.finishes[0].transport, "cancelled");
});

function cloudBridge() {
  const startCalls = [];
  const listeners = {};
  return {
    startCalls,
    electronAPI: {
      startAgentStream: (...args) => startCalls.push(args),
      cancelAgentStream() {},
      onAgentStreamChunk: (cb) => ((listeners.chunk = cb), () => {}),
      onAgentStreamError: (cb) => ((listeners.error = cb), () => {}),
      onAgentStreamEnd: (cb) => ((listeners.end = cb), () => {}),
    },
    step(chunks) {
      const [requestId] = startCalls.at(-1);
      for (const chunk of chunks) listeners.chunk({ requestId, chunk });
      listeners.end({ requestId });
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the Cloud agent's steps and look_at_screen carry refs main records; nothing begun here", async (t) => {
  const bridge = cloudBridge();
  const { service, usage, drain } = await load(t, bridge.electronAPI);
  const output = collect(
    service.processTextStreamingCloud([{ role: "user", content: "Check" }], {
      systemPrompt: "Answer.",
      tools: [{ name: "lookup", description: "Look up", parameters: {} }],
      executeToolCall: async () => ({ data: "ok", displayText: "" }),
      usageFeature: "assistant",
      usageCorrelation: TURN,
    })
  );
  await tick();
  bridge.step([{ type: "tool_call", id: "c1", name: "lookup", arguments: "{}" }]);
  await tick();
  bridge.step([{ type: "content", text: "Found it." }]);
  await output;

  const screen = service.askAboutScreen(
    "What does it say?",
    { data: "SCREEN", mediaType: "image/jpeg" },
    "Read the screen.",
    undefined,
    TURN
  );
  await tick();
  bridge.step([{ type: "content", text: "It says hello." }]);
  await screen;
  await drain();

  const refs = bridge.startCalls.map(([, , opts]) => opts.usage);
  assert.deepEqual(
    refs.map((ref) => [ref.feature, ref.attempt, ref.correlation?.turnRef]),
    [
      ["assistant", 1, TURN.turnRef],
      ["assistant", 2, TURN.turnRef],
      ["assistant", 1, TURN.turnRef],
    ]
  );
  assert.equal(refs[0].operationId, refs[1].operationId, "one turn, one operation");
  assert.notEqual(refs[2].operationId, refs[0].operationId, "the screen read is its own request");
  assert.deepEqual(usage.begins, []);
});
