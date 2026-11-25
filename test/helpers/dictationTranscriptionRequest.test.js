const test = require("node:test");
const assert = require("node:assert/strict");

const {
  DICTATION_STT_PARTITION,
  MAX_SENDS,
  TEST_HOSTED_DEADLINE_ENV,
  registerDictationTranscriptionIpc,
  runHistoryTranscriptionRequest,
  runTranscriptionRequest,
  transcriptionRequestFrom,
  usesLocalDeadline,
} = require("../../src/helpers/dictationTranscriptionRequest.js");
const { createTranscriptionPools } = require("../../src/helpers/transcriptionPools.js");
const { memoryUsageLedger } = require("./harness/usageLedgerMemory.js");

// Main's live dictation request: one retry on our own deadline before any
// answer, never after an HTTP error, a started answer, a cancel or a second
// timeout; the pool of a send that timed out is retired and closed in the
// background, never awaited. The stall watch (hosted endpoints, before the
// answer's headers): an upload that stopped moving for 8 s, or a handed-off
// body with no headers past its allowance, is aborted and replaced at once on
// another pool, within the attempt's deadline and the send cap. Synthetic
// audio and text only.

const encoder = new TextEncoder();
const abortError = () => new DOMException("The operation was aborted.", "AbortError");

// A body that sends `chunks` and then, unless `end`, nothing more: it errors
// only when the request is aborted, as a dead connection's would.
function bodyResponse({ status = 200, headers = {}, chunks = [], end = false, signal }) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (end) controller.close();
      signal?.addEventListener("abort", () => {
        try {
          controller.error(abortError());
        } catch {
          // Already closed.
        }
      });
    },
  });
  return new Response(body, { status, headers });
}

// A server that accepted the upload and never answers.
const silent = (signal) =>
  new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(abortError())));

const jsonAnswer = (text) =>
  new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { "content-type": "application/json", "x-request-id": "req_1" },
  });

const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
const SSE_HEADERS = { "content-type": "text/event-stream" };

function request(overrides = {}) {
  return transcriptionRequestFrom({
    endpoint: "https://stt.example.com/v1/audio/transcriptions",
    headers: { Authorization: "Bearer test-key", Cookie: "session=1" },
    fields: [
      ["model", "whisper-1"],
      ["keywords[]", "Ozempic"],
      ["keywords[]", "OpenWhispr"],
    ],
    file: { bytes: new Uint8Array(64), name: "audio.wav", type: "audio/wav" },
    audioSeconds: 2,
    errorContext: { provider: "OpenAI", selfHosted: false, model: "whisper-1" },
    ...overrides,
  });
}

// `answers[i]` answers attempt i+1: (init) => Response | Promise.
function harness(answers, { deadlines = [40, 60], idleMs = 30, ...rest } = {}) {
  const events = [];
  const inits = [];
  const deadlineCalls = [];
  const options = {
    request: request(rest.requestOverrides),
    fetch: async (url, init) => {
      inits.push(init);
      events.push(`fetch${inits.length}`);
      const answer = answers[inits.length - 1];
      return answer ? answer(init) : silent(init.signal);
    },
    resetPool: async () => {
      events.push("reset");
      await rest.onReset?.();
    },
    deadlineFor: (args) => {
      deadlineCalls.push(args);
      return deadlines[args.attempt - 1];
    },
    idleMs,
    ...(rest.cancelSignal ? { cancelSignal: rest.cancelSignal } : {}),
    ...(rest.local !== undefined ? { local: rest.local } : {}),
  };
  return { events, inits, deadlineCalls, run: () => runTranscriptionRequest(options) };
}

test("our deadline before any answer retries once, after the pool's reset began", async () => {
  const h = harness([(init) => silent(init.signal), () => jsonAnswer("hello there")]);
  const answer = await h.run();
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2"]);
  assert.equal(answer.ok, true);
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.body).text, "hello there");
  assert.equal(answer.attempts, 2);
  assert.equal(answer.headers["x-request-id"], "req_1");
  assert.deepEqual(
    h.deadlineCalls.map((call) => call.attempt),
    [1, 2]
  );
  assert.ok(h.deadlineCalls[0].bytesSent > 64, "the deadline counts every byte sent");
  assert.equal(h.deadlineCalls[0].audioSeconds, 2);
});

test("a second timeout is PROVIDER_TIMEOUT, after resetting the pool again", async () => {
  const h = harness([]);
  await assert.rejects(h.run(), (error) => {
    assert.equal(error.code, "PROVIDER_TIMEOUT");
    assert.equal(error.messageKey, "providerErrors.timeout");
    assert.equal(error.messageParams.provider, "OpenAI");
    assert.equal(error.technicalDetails.underlyingError, "TRANSCRIPTION_REQUEST_TIMEOUT");
    return true;
  });
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2", "reset"]);
});

test("a self-hosted timeout says your server took too long", async () => {
  const h = harness([], {
    requestOverrides: {
      errorContext: { provider: "OpenAI", selfHosted: true, model: "whisper-1" },
    },
  });
  await assert.rejects(h.run(), (error) => {
    assert.equal(error.messageKey, "providerErrors.selfHosted.timeout");
    assert.equal(error.message, "Your server took too long to respond.");
    return true;
  });
});

test("an HTTP error is the answer: never retried, and no pool reset", async () => {
  const h = harness([
    () =>
      new Response('{"error":"overloaded"}', {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
  ]);
  const answer = await h.run();
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 503);
  assert.equal(answer.body, '{"error":"overloaded"}');
  assert.deepEqual(h.events, ["fetch1"]);
});

test("an HTTP error whose body stalls keeps its status and is never retried", async () => {
  const h = harness([
    (init) => bodyResponse({ status: 500, chunks: ['{"err'], signal: init.signal }),
  ]);
  const answer = await h.run();
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 500);
  assert.equal(answer.body, "");
  assert.equal(answer.attempts, 1);
  assert.deepEqual(h.events, ["fetch1", "reset"]);
});

test("a JSON answer that stops after its first bytes times out without a retry", async () => {
  const h = harness([(init) => bodyResponse({ chunks: ['{"text":"hel'], signal: init.signal })]);
  await assert.rejects(h.run(), (error) => error.code === "PROVIDER_TIMEOUT");
  assert.deepEqual(h.events, ["fetch1", "reset"]);
});

test("headers without a body byte are no answer yet: retried", async () => {
  const h = harness([
    (init) => bodyResponse({ chunks: [], signal: init.signal }),
    () => jsonAnswer("second try"),
  ]);
  const answer = await h.run();
  assert.equal(JSON.parse(answer.body).text, "second try");
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2"]);
});

test("a stream that goes idle after transcript events times out without a retry", async () => {
  const h = harness(
    [
      (init) =>
        bodyResponse({
          headers: SSE_HEADERS,
          chunks: [sse({ type: "transcript.text.delta", delta: "Hello" })],
          signal: init.signal,
        }),
    ],
    { deadlines: [1_000, 1_000], idleMs: 25, requestOverrides: { stream: true } }
  );
  await assert.rejects(h.run(), (error) => error.code === "PROVIDER_TIMEOUT");
  assert.deepEqual(h.events, ["fetch1", "reset"]);
});

test("a stream idle before any transcript event is retried", async () => {
  const h = harness(
    [
      (init) =>
        bodyResponse({ headers: SSE_HEADERS, chunks: [": keep-alive\n\n"], signal: init.signal }),
      (init) =>
        bodyResponse({
          headers: SSE_HEADERS,
          chunks: [sse({ type: "transcript.text.done", text: "after retry" })],
          end: true,
          signal: init.signal,
        }),
    ],
    { deadlines: [1_000, 1_000], idleMs: 25, requestOverrides: { stream: true } }
  );
  const answer = await h.run();
  assert.equal(answer.streamed, true);
  assert.equal(answer.text, "after retry");
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2"]);
});

test("a terminal event completes the answer though the server keeps the stream open", async () => {
  const h = harness(
    [
      (init) =>
        bodyResponse({
          headers: SSE_HEADERS,
          chunks: [
            sse({ type: "transcript.text.delta", delta: "Hello wor" }),
            sse({ type: "transcript.text.done", text: "Hello world" }),
          ],
          signal: init.signal,
        }),
    ],
    { deadlines: [5_000, 5_000], idleMs: 5_000, requestOverrides: { stream: true } }
  );
  const started = Date.now();
  const answer = await h.run();
  assert.ok(Date.now() - started < 1_000, "completed on the event, not a timer");
  assert.equal(answer.text, "Hello world");
  assert.equal(answer.stats.usedFinalText, true);
  assert.equal(h.inits[0].signal.aborted, true, "the open stream is released");
  assert.deepEqual(h.events, ["fetch1"]);
});

test("a cancel during the first attempt never retries or reports", async () => {
  const cancel = new AbortController();
  const h = harness(
    [
      (init) => {
        setImmediate(() => cancel.abort());
        return silent(init.signal);
      },
    ],
    { deadlines: [5_000, 5_000], cancelSignal: cancel.signal }
  );
  assert.deepEqual(await h.run(), { cancelled: true });
  assert.deepEqual(h.events, ["fetch1"]);
});

test("a cancel during the retry, or as the pool resets, stays a cancel", async () => {
  const duringRetry = new AbortController();
  const retry = harness(
    [
      (init) => silent(init.signal),
      (init) => {
        setImmediate(() => duringRetry.abort());
        return silent(init.signal);
      },
    ],
    { deadlines: [20, 5_000], cancelSignal: duringRetry.signal }
  );
  assert.deepEqual(await retry.run(), { cancelled: true });
  assert.deepEqual(retry.events, ["fetch1", "reset", "fetch2"]);

  const duringReset = new AbortController();
  const reset = harness([], {
    deadlines: [20, 5_000],
    cancelSignal: duringReset.signal,
    onReset: () => duringReset.abort(),
  });
  assert.deepEqual(await reset.run(), { cancelled: true });
  assert.deepEqual(reset.events, ["fetch1", "reset"]);
});

test("a cancel that lands with the deadline is a cancel, told apart by its signal", async () => {
  const cancel = new AbortController();
  const timers = [];
  const options = {
    request: request(),
    fetch: (_url, init) => silent(init.signal),
    cancelSignal: cancel.signal,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => {},
    deadlineFor: () => 1,
  };
  const pending = runTranscriptionRequest(options);
  await new Promise((resolve) => setImmediate(resolve));
  // Both before the attempt's continuation runs.
  timers[0]();
  cancel.abort();
  assert.deepEqual(await pending, { cancelled: true });
});

test("a transient pre-header network failure retires the pool and retries once", async () => {
  const h = harness([
    () => {
      throw new Error("net::ERR_CONNECTION_CLOSED");
    },
    () => jsonAnswer("hello there"),
  ]);
  const answer = await h.run();
  assert.equal(answer.ok, true);
  assert.equal(answer.attempts, 2);
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2"]);
  assert.deepEqual(
    h.deadlineCalls.map((call) => call.attempt),
    [1, 2]
  );
});

test("a second transient network failure keeps its attempts in technical details", async () => {
  const h = harness([
    () => {
      throw new Error("net::ERR_CONNECTION_CLOSED");
    },
    () => {
      throw new Error("net::ERR_CONNECTION_RESET");
    },
  ]);
  await assert.rejects(h.run(), (error) => {
    assert.equal(error.code, "PROVIDER_UNREACHABLE");
    assert.equal(error.technicalDetails.attempts, 2);
    return true;
  });
  assert.deepEqual(h.events, ["fetch1", "reset", "fetch2", "reset"]);
});

test("a permanent certificate failure is not retried", async () => {
  const h = harness([
    () => {
      const error = new Error("certificate has expired");
      error.code = "CERT_HAS_EXPIRED";
      throw error;
    },
  ]);
  await assert.rejects(h.run(), (error) => error.code === "PROVIDER_UNREACHABLE");
  assert.deepEqual(h.events, ["fetch1"]);
});

test("the request carries only the auth headers and the form, file first", async () => {
  const h = harness([() => jsonAnswer("ok")]);
  await h.run();
  const init = h.inits[0];
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { Authorization: "Bearer test-key" });
  const names = [...init.body.keys()];
  assert.deepEqual(names, ["file", "model", "keywords[]", "keywords[]"]);
  assert.deepEqual(init.body.getAll("keywords[]"), ["Ozempic", "OpenWhispr"]);
  assert.equal(init.body.get("file").name, "audio.wav");
  assert.equal(init.body.get("file").type, "audio/wav");
});

test("requests are validated: an http(s) endpoint and audio bytes", () => {
  assert.throws(() => request({ endpoint: "file:///etc/passwd" }), /endpoint/);
  assert.throws(() => request({ endpoint: "not a url" }), /endpoint/);
  assert.throws(() => request({ file: { bytes: "audio" } }), /audio/);
  const normalized = request({ fields: [["model", "m"], ["bad", 1], "x"], stream: "yes" });
  assert.deepEqual(normalized.fields, [["model", "m"]]);
  assert.equal(normalized.stream, false);
  assert.equal(normalized.errorContext.surface, "transcription");
});

test("local servers get the local budget unless the test override asks for the hosted one", () => {
  const local = "http://127.0.0.1:8178/v1/audio/transcriptions";
  assert.equal(usesLocalDeadline(local, { env: {} }), true);
  assert.equal(usesLocalDeadline(local, { env: { [TEST_HOSTED_DEADLINE_ENV]: "1" } }), false);
  assert.equal(usesLocalDeadline("https://api.openai.com/v1", { env: {} }), false);
  assert.equal(usesLocalDeadline("https://stt.example.com", { selfHosted: true, env: {} }), true);
});

function fakeIpc() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn),
      on: (channel, fn) => listeners.set(channel, fn),
    },
    invoke: (sender, payload) =>
      handlers.get("dictation-transcription-request")({ sender }, payload),
    cancel: (sender, id) => listeners.get("dictation-transcription-cancel")({ sender }, id),
  };
}

function fakeSender(id) {
  const destroyed = new Set();
  return {
    id,
    once: (event, fn) => event === "destroyed" && destroyed.add(fn),
    removeListener: (event, fn) => destroyed.delete(fn),
    destroy: () => [...destroyed].forEach((fn) => fn()),
  };
}

const payload = (requestId) => ({
  requestId,
  endpoint: "https://stt.example.com/v1/audio/transcriptions",
  headers: {},
  fields: [["model", "whisper-1"]],
  file: { bytes: new Uint8Array(8).buffer, name: "audio.webm", type: "audio/webm" },
  audioSeconds: 1,
  errorContext: { provider: "OpenAI" },
});

test("main's handler: a cancel names its request, from the window that sent it", async () => {
  const ipc = fakeIpc();
  const partitions = [];
  const resets = [];
  const pool = {
    fetch: (_url, init) => silent(init.signal),
    closeAllConnections: async () => resets.push(true),
  };
  registerDictationTranscriptionIpc({
    ipcMain: ipc.ipcMain,
    getPool: (partition) => {
      partitions.push(partition);
      return pool;
    },
    logger: null,
    env: {},
  });
  const window = fakeSender(7);
  const other = fakeSender(8);
  const pending = ipc.invoke(window, payload("req-a"));
  await new Promise((resolve) => setImmediate(resolve));
  ipc.cancel(other, "req-a");
  ipc.cancel(window, "req-b");
  await new Promise((resolve) => setTimeout(resolve, 10));
  ipc.cancel(window, "req-a");
  assert.deepEqual(await pending, { success: false, cancelled: true });
  assert.deepEqual(partitions, [DICTATION_STT_PARTITION]);
  assert.equal(resets.length, 0, "a cancel never resets the pool");

  const closing = ipc.invoke(window, payload("req-c"));
  await new Promise((resolve) => setImmediate(resolve));
  window.destroy();
  assert.deepEqual(await closing, { success: false, cancelled: true });
});

test("main's handler returns a timeout as classified fields that survive IPC", async () => {
  const ipc = fakeIpc();
  registerDictationTranscriptionIpc({
    ipcMain: ipc.ipcMain,
    getPool: () => ({ fetch: () => Promise.reject(new Error("net::ERR_TIMED_OUT")) }),
    logger: null,
    env: {},
  });
  const reply = await ipc.invoke(fakeSender(1), payload("req-t"));
  assert.equal(reply.success, false);
  assert.equal(reply.code, "PROVIDER_TIMEOUT");
  assert.equal(reply.messageKey, "providerErrors.timeout");
  assert.equal(reply.cancelled, undefined);

  const invalid = await ipc.invoke(fakeSender(1), { ...payload("req-x"), endpoint: "ftp://x" });
  assert.equal(invalid.success, false);
  assert.match(invalid.error, /endpoint/);
});

// ── Azure Speech: the two allowlisted extensions ─────────────────────────────

const AZURE_URL =
  "https://res.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15";

test("Azure Speech: its key header and the `audio` part name are the only extensions", async () => {
  const azure = request({
    endpoint: AZURE_URL,
    headers: {
      "Ocp-Apim-Subscription-Key": "az-key",
      Authorization: "Bearer other",
      "api-key": "other",
      Cookie: "session=1",
    },
    fields: [["definition", '{"enhancedMode":{"enabled":true,"model":"MAI-Transcribe-2"}}']],
    audioPart: "audio",
    errorContext: {
      provider: "Azure Speech",
      providerId: "azure-speech",
      model: "MAI-Transcribe-2",
    },
  });
  // The key travels alone: no other credential rides along with it.
  assert.deepEqual(azure.headers, { "Ocp-Apim-Subscription-Key": "az-key" });
  assert.equal(azure.audioPart, "audio");
  assert.equal(azure.errorContext.providerId, "azure-speech");

  const inits = [];
  await runTranscriptionRequest({
    request: azure,
    fetch: async (_url, init) => {
      inits.push(init);
      return jsonAnswer("ok");
    },
  });
  assert.deepEqual([...inits[0].body.keys()], ["audio", "definition"]);
  assert.equal(inits[0].body.get("audio").name, "audio.wav");

  // Any other part name is refused; none means `file`, as before.
  assert.throws(() => request({ audioPart: "upload" }), /audio part/);
  assert.equal(request().audioPart, "file");
  // Another provider can't borrow Azure's error wording.
  assert.equal(
    request({ errorContext: { provider: "OpenAI", providerId: "copilot" } }).errorContext
      .providerId,
    undefined
  );
});

test("Azure Speech: main refuses its key for anything but a Speech resource's transcribe URL", () => {
  const withKey = (endpoint) =>
    request({ endpoint, headers: { "ocp-apim-subscription-key": "az-key" }, audioPart: "audio" });
  for (const endpoint of [
    "https://stt.example.com/v1/audio/transcriptions",
    "https://res.openai.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "https://res.cognitiveservices.azure.com.evil.example/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "http://res.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "https://res.cognitiveservices.azure.com/other?api-version=2025-10-15",
    // The field accepts a Foundry endpoint, but the key only goes to the
    // documented host it's converted to.
    "https://res.services.ai.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "https://res.services.ai.azure.com/api/projects/p1/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "https://res.cognitiveservices.azure.com:8443/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    "https://user:pw@res.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
  ]) {
    assert.throws(() => withKey(endpoint), /Speech resource/, endpoint);
  }
  assert.equal(withKey(AZURE_URL).endpoint, AZURE_URL);
  assert.equal(
    withKey(
      "https://westus2.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15"
    ).headers["Ocp-Apim-Subscription-Key"],
    "az-key"
  );
});

test("main's handler refuses an Azure key bound for another endpoint, sending nothing", async () => {
  const ipc = fakeIpc();
  const fetched = [];
  registerDictationTranscriptionIpc({
    ipcMain: ipc.ipcMain,
    getPool: () => ({
      fetch: async (url) => {
        fetched.push(url);
        return jsonAnswer("ok");
      },
    }),
    logger: null,
    env: {},
  });
  const reply = await ipc.invoke(fakeSender(1), {
    ...payload("req-az"),
    headers: { "Ocp-Apim-Subscription-Key": "az-key" },
    audioPart: "audio",
  });
  assert.equal(reply.success, false);
  assert.match(reply.error, /Speech resource/);
  assert.deepEqual(fetched, []);
});

test("Azure's request id comes back with the answer", async () => {
  const inits = [];
  const answer = await runTranscriptionRequest({
    request: request({
      endpoint: AZURE_URL,
      headers: { "Ocp-Apim-Subscription-Key": "az-key" },
      audioPart: "audio",
    }),
    fetch: async (_url, init) => {
      inits.push(init);
      return new Response('{"error":{"code":"404","message":"Resource not found"}}', {
        status: 404,
        headers: { "apim-request-id": "apim-1" },
      });
    },
  });
  assert.equal(answer.status, 404);
  assert.equal(answer.headers["apim-request-id"], "apim-1");
});

// ── Rate limits: up to two more sends after a 429 that means "slow down" ────

const RATE_LIMIT_BODY = JSON.stringify({
  error: { message: "Rate limit reached. Please try again later.", code: "rate_limit_exceeded" },
});
const rateLimited =
  (headers = {}, body = RATE_LIMIT_BODY) =>
  () =>
    new Response(body, {
      status: 429,
      headers: { "content-type": "application/json", ...headers },
    });

// Deadlines (and the idle timer) run for real and are cleared once an answer
// arrives; every other timer is a rate-limit wait: recorded, then fired at
// once (or held, to cancel during it).
function rateLimitHarness(
  answers,
  { deadlines = [50_000, 50_000], holdWaits = false, cancel, now, random = () => 0 } = {}
) {
  const events = [];
  const waits = [];
  const cleared = [];
  const deadlineCalls = [];
  const logs = [];
  const realTimers = new Set([...deadlines, 50_000]);
  const log = (level) => (message, meta) => logs.push({ level, message, meta });
  const options = {
    request: request(),
    fetch: async (_url, init) => {
      const send = events.filter((event) => event.startsWith("fetch")).length + 1;
      events.push(`fetch${send}`);
      const answer = answers[send - 1];
      return answer ? answer(init) : silent(init.signal);
    },
    resetPool: async () => events.push("reset"),
    deadlineFor: (args) => {
      deadlineCalls.push(args);
      return deadlines[args.attempt - 1];
    },
    idleMs: 50_000,
    setTimer: (fn, ms) => {
      if (realTimers.has(ms)) return setTimeout(fn, ms);
      waits.push(ms);
      events.push(`wait${ms}`);
      return holdWaits ? { held: fn } : setTimeout(fn, 0);
    },
    clearTimer: (timer) => (timer?.held ? cleared.push(timer) : clearTimeout(timer)),
    logger: { debug: log("debug"), info: log("info"), warn: log("warn") },
    random,
    ...(now ? { now } : {}),
    ...(cancel ? { cancelSignal: cancel.signal } : {}),
  };
  return {
    events,
    waits,
    cleared,
    deadlineCalls,
    logs,
    rateLimitLogs: () =>
      logs.filter((entry) => entry.message === "Transcription request rate-limited"),
    run: () => runTranscriptionRequest(options),
  };
}

test("a rate-limited answer is sent again after about a second, and the retry's answer is the answer", async () => {
  const h = rateLimitHarness([rateLimited(), () => jsonAnswer("after the limit")], {
    random: () => 0.5,
  });
  const answer = await h.run();
  assert.equal(answer.ok, true);
  assert.equal(JSON.parse(answer.body).text, "after the limit");
  assert.equal(answer.attempts, 2);
  assert.equal(answer.retryAfterMs, undefined, "a success says nothing about waiting");
  // 1 s plus jitter (here half of the 250 ms), and no pool reset: the connection answered.
  assert.deepEqual(h.events, ["fetch1", "wait1125", "fetch2"]);
  assert.deepEqual(h.rateLimitLogs(), [
    {
      level: "warn",
      message: "Transcription request rate-limited",
      meta: {
        endpoint: "https://stt.example.com/v1/audio/transcriptions",
        attempt: 1,
        status: 429,
        retryAfterMs: null,
        waitMs: 1125,
        retrying: true,
      },
    },
  ]);
  // Nothing of the answer is logged.
  assert.ok(!JSON.stringify(h.logs).includes("Rate limit reached"));

  const jittered = rateLimitHarness([rateLimited(), () => jsonAnswer("ok")], {
    random: () => 0.9999,
  });
  await jittered.run();
  assert.ok(jittered.waits[0] >= 1000 && jittered.waits[0] <= 1250, `${jittered.waits[0]}`);
});

test("three rate-limited answers: waits of 1 s then 2 s, and the third 429 is the answer", async () => {
  const h = rateLimitHarness([rateLimited(), rateLimited(), rateLimited(), () => jsonAnswer("x")]);
  const answer = await h.run();
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 429);
  assert.equal(answer.attempts, 3);
  assert.equal(JSON.parse(answer.body).error.code, "rate_limit_exceeded");
  assert.deepEqual(h.events, ["fetch1", "wait1000", "fetch2", "wait2000", "fetch3"]);
  assert.deepEqual(
    h.rateLimitLogs().map(({ meta }) => [meta.attempt, meta.waitMs, meta.retrying]),
    [
      [1, 1000, true],
      [2, 2000, true],
      [3, null, false],
    ]
  );
});

test("Retry-After is honored: seconds, retry-after-ms and an HTTP date", async () => {
  const seconds = rateLimitHarness([rateLimited({ "retry-after": "2" }), () => jsonAnswer("ok")]);
  const answer = await seconds.run();
  assert.equal(answer.ok, true);
  assert.equal(answer.attempts, 2);
  assert.deepEqual(seconds.waits, [2000], "exactly the 2 s asked for, no jitter");
  assert.equal(seconds.rateLimitLogs()[0].meta.retryAfterMs, 2000);

  const ms = rateLimitHarness([
    rateLimited({ "retry-after-ms": "1500", "retry-after": "9" }),
    () => jsonAnswer("ok"),
  ]);
  await ms.run();
  assert.deepEqual(ms.waits, [1500], "retry-after-ms is the more precise one");

  const at = Date.parse("Thu, 12 Nov 2026 19:22:00 GMT");
  const date = rateLimitHarness(
    [rateLimited({ "retry-after": "Thu, 12 Nov 2026 19:22:03 GMT" }), () => jsonAnswer("ok")],
    { now: () => at }
  );
  await date.run();
  assert.deepEqual(date.waits, [3000]);
});

test("a provider asking to wait more than 10 s isn't retried: its 429 is the answer, with the wait", async () => {
  const h = rateLimitHarness([rateLimited({ "retry-after": "60" }), () => jsonAnswer("never")]);
  const answer = await h.run();
  assert.equal(answer.status, 429);
  assert.equal(answer.attempts, 1);
  assert.equal(answer.retryAfterMs, 60_000);
  assert.deepEqual(h.events, ["fetch1"]);
  assert.deepEqual(h.rateLimitLogs()[0].meta, {
    endpoint: "https://stt.example.com/v1/audio/transcriptions",
    attempt: 1,
    status: 429,
    retryAfterMs: 60_000,
    waitMs: null,
    retrying: false,
  });
});

test("out of credit is never retried, nor is a 429 whose body stalled", async () => {
  const quota = rateLimitHarness([
    rateLimited(
      {},
      JSON.stringify({
        error: { message: "You exceeded your current quota.", code: "insufficient_quota" },
      })
    ),
    () => jsonAnswer("never"),
  ]);
  const answer = await quota.run();
  assert.equal(answer.status, 429);
  assert.equal(answer.attempts, 1);
  assert.deepEqual(quota.events, ["fetch1"]);
  assert.deepEqual(quota.rateLimitLogs(), [], "out of credit isn't a rate limit");

  const stalled = rateLimitHarness(
    [(init) => bodyResponse({ status: 429, chunks: ['{"err'], signal: init.signal })],
    { deadlines: [30, 45] }
  );
  const stalledAnswer = await stalled.run();
  assert.equal(stalledAnswer.status, 429);
  assert.equal(stalledAnswer.attempts, 1);
  assert.deepEqual(stalled.events, ["fetch1", "reset"]);
});

test("a cancel during the wait ends it at once and sends nothing more", async () => {
  const cancel = new AbortController();
  const h = rateLimitHarness([rateLimited(), () => jsonAnswer("never")], {
    holdWaits: true,
    cancel,
  });
  const pending = h.run();
  while (h.waits.length === 0) await new Promise((resolve) => setImmediate(resolve));
  cancel.abort();
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(h.events, ["fetch1", "wait1000"]);
  assert.equal(h.cleared.length, 1, "the wait's timer is cleared");
  assert.equal(h.logs.at(-1).meta.stage, "rate-limit-wait");
});

test("rate-limit retries keep the first attempt's deadline; a timeout after them still retries once", async () => {
  const h = rateLimitHarness(
    [rateLimited(), (init) => silent(init.signal), () => jsonAnswer("third send")],
    { deadlines: [30, 45] }
  );
  const answer = await h.run();
  assert.equal(answer.ok, true);
  assert.equal(JSON.parse(answer.body).text, "third send");
  assert.equal(answer.attempts, 3, "every send counts");
  assert.deepEqual(h.events, ["fetch1", "wait1000", "fetch2", "reset", "fetch3"]);
  assert.deepEqual(
    h.deadlineCalls.map((call) => call.attempt),
    [1, 1, 2],
    "the rate-limit retry ran on the first budget; the timeout retry on the retry's"
  );
});

test("retryAfterMsFrom reads seconds, milliseconds and dates, and nothing else", () => {
  const { retryAfterMsFrom } = require("../../src/helpers/dictationTranscriptionRequest.js");
  assert.equal(retryAfterMsFrom({ "retry-after": "2" }), 2000);
  assert.equal(retryAfterMsFrom({ "retry-after": "0.5" }), 500);
  assert.equal(retryAfterMsFrom({ "retry-after-ms": "250" }), 250);
  const now = Date.parse("Thu, 12 Nov 2026 19:22:00 GMT");
  assert.equal(retryAfterMsFrom({ "retry-after": "Thu, 12 Nov 2026 19:21:00 GMT" }, now), 0);
  assert.equal(retryAfterMsFrom({ "retry-after": "soon" }), null);
  assert.equal(retryAfterMsFrom({ "retry-after": "-3" }), null);
  assert.equal(retryAfterMsFrom({}), null);
  assert.equal(retryAfterMsFrom(undefined), null);
});

// ── Stall watch: abort and replace on another pool ───────────────────────────

const { fakeClock } = require("./harness/fakeClock.js");

// A transport that reports upload progress as net.request does: the test sets
// each send's progress (`upload(current, total)`) and its answer
// (`respond(response)`); an abort rejects it, as a dead connection's would.
function fakeTransport() {
  const sends = [];
  const fetch = (url, init) => {
    const send = {
      partition: init.partition ?? null,
      init,
      progress: { active: false, started: false, current: 0, total: 0 },
      aborted: false,
      upload(current, total) {
        send.progress = { active: true, started: true, current, total };
      },
    };
    sends.push(send);
    init.watchUpload?.(() => send.progress);
    return new Promise((resolve, reject) => {
      send.respond = resolve;
      init.signal.addEventListener(
        "abort",
        () => {
          send.aborted = true;
          reject(abortError());
        },
        { once: true }
      );
    });
  };
  return { fetch, sends };
}

// One request over a pool set (`ow-test-stt`, `-b`, …) on the fake transport,
// in fake time. Closes are recorded and, unless `closesEnd`, never end.
function stallHarness({
  deadlines = [30_000, 45_000],
  local = false,
  closesEnd = false,
  usage = null,
  cancel = null,
  onLog = null,
  fetchOn = null,
} = {}) {
  const clock = fakeClock();
  const transport = fakeTransport();
  const logs = [];
  const closes = [];
  const log = (level) => (message, meta) => {
    logs.push({ level, message, meta });
    onLog?.({ level, message, meta });
  };
  const logger = { debug: log("debug"), info: log("info"), warn: log("warn") };
  const pools = createTranscriptionPools({
    base: "ow-test-stt",
    getPool: (name) => ({
      fetch: (url, init) =>
        fetchOn ? fetchOn(name, url, init) : transport.fetch(url, { ...init, partition: name }),
      closeAllConnections: () => {
        closes.push(name);
        return closesEnd ? Promise.resolve() : new Promise(() => {});
      },
    }),
    logger,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
  });
  let settledAt = null;
  const result = runTranscriptionRequest({
    request: request(),
    pools,
    local,
    logger,
    usage,
    cancelSignal: cancel?.signal ?? null,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    deadlineFor: ({ attempt }) => deadlines[attempt - 1],
  }).then(
    (value) => ((settledAt = clock.now()), { value }),
    (error) => ((settledAt = clock.now()), { error })
  );
  const startedAt = clock.now();
  return {
    clock,
    transport,
    logs,
    closes,
    pools,
    result,
    elapsed: () => settledAt - startedAt,
    stalls: () => logs.filter((entry) => entry.message === "Transcription request stalled"),
  };
}

const speechOperation = (usage) =>
  usage.ledger.operation({ feature: "recognition", provider: "openai", model: "whisper-1" });

test("an upload that hasn't moved for 8 s is aborted and replaced at once on another pool", async () => {
  const usage = memoryUsageLedger();
  const h = stallHarness({ usage: speechOperation(usage) });
  await h.clock.advance(0);
  const [first] = h.transport.sends;
  // Some bytes went out, then nothing more.
  first.upload(16_000, 600_000);
  await h.clock.advance(7_500);
  assert.equal(h.transport.sends.length, 1, "not before 8 s without progress");
  await h.clock.advance(1_000);
  assert.equal(first.aborted, true);
  assert.equal(h.transport.sends.length, 2, "the replacement went out at once");
  assert.deepEqual(
    h.transport.sends.map((send) => send.partition),
    ["ow-test-stt", "ow-test-stt-b"]
  );
  assert.deepEqual(h.closes, ["ow-test-stt"], "the stalled pool closes in the background");
  assert.equal(h.pools.states()["ow-test-stt"], "closing");

  const second = h.transport.sends[1];
  second.upload(600_000, 600_000);
  await h.clock.advance(400);
  second.respond(jsonAnswer("replaced"));
  const { value } = await h.result;
  assert.equal(JSON.parse(value.body).text, "replaced");
  assert.equal(value.attempts, 2);

  const [stall] = h.stalls();
  assert.equal(stall.level, "warn");
  assert.deepEqual(
    [stall.meta.reason, stall.meta.uploadedBytes, stall.meta.pool, stall.meta.replacing],
    ["no-progress", 16_000, "ow-test-stt", true]
  );
  assert.equal(stall.meta.elapsedMs, 8_250);
  assert.equal(stall.meta.attempt, 1);
  assert.ok(!JSON.stringify(h.logs).includes("test-key"), "never a header");

  // The AI usage record: the stalled send and its replacement, numbered.
  const rows = usage.list();
  assert.deepEqual(
    rows.map((row) => [row.attempt, row.transport, row.code ?? null]),
    [
      [1, "timeout", "STALLED"],
      [2, "answered", null],
    ]
  );
  assert.equal(rows[0].upload_ms ?? null, null, "its body never went out");
  assert.equal(rows[0].headers_ms ?? null, null);
  assert.ok(rows[1].upload_ms > 0 && rows[1].upload_ms <= rows[1].headers_ms);
  assert.equal(rows[1].headers_ms, 650);
});

test("a slow upload that keeps moving is never replaced", async () => {
  const h = stallHarness({ deadlines: [90_000, 135_000] });
  await h.clock.advance(0);
  const [send] = h.transport.sends;
  const total = 2_560_000;
  // 256 KB every 7 s: about 37 KB/s, 70 s for the whole body.
  for (let sent = 256_000; sent <= total; sent += 256_000) {
    send.upload(sent, total);
    await h.clock.advance(7_000);
  }
  await h.clock.advance(2_000);
  send.respond(jsonAnswer("slow but fine"));
  const { value } = await h.result;
  assert.equal(JSON.parse(value.body).text, "slow but fine");
  assert.equal(value.attempts, 1);
  assert.equal(h.transport.sends.length, 1);
  assert.deepEqual(h.stalls(), []);
  assert.deepEqual(h.closes, []);
});

test("a body handed off with no answer is replaced after 10 s + 0.25 s per audio second", async () => {
  const h = stallHarness();
  await h.clock.advance(0);
  h.transport.sends[0].upload(600, 600);
  // Handed off at the first progress read (250 ms); 2 s of audio: 10.5 s.
  await h.clock.advance(10_600);
  assert.equal(h.transport.sends.length, 1, "within the allowance");
  await h.clock.advance(400);
  assert.equal(h.transport.sends.length, 2);
  const [stall] = h.stalls();
  assert.deepEqual(
    [stall.meta.reason, stall.meta.uploadedBytes, stall.meta.elapsedMs],
    ["no-answer", 600, 10_750]
  );
  h.transport.sends[1].respond(jsonAnswer("second"));
  const { value } = await h.result;
  assert.equal(value.attempts, 2);
  // The replacement runs on what's left of the first attempt's 30 s.
  const answered = h.logs.find((entry) => entry.message === "Transcription request answered");
  assert.equal(answered.meta.deadlineMs, 30_000 - 10_750);
});

test("an HTTP error answer stops everything, slow upload or not", async () => {
  const h = stallHarness();
  await h.clock.advance(0);
  const [send] = h.transport.sends;
  send.upload(300, 600);
  await h.clock.advance(5_000);
  send.respond(
    new Response('{"error":"overloaded"}', {
      status: 503,
      headers: { "content-type": "application/json" },
    })
  );
  const { value } = await h.result;
  assert.equal(value.status, 503);
  assert.equal(value.attempts, 1);
  await h.clock.advance(60_000);
  assert.equal(h.transport.sends.length, 1, "nothing more after the answer");
  assert.deepEqual(h.closes, [], "an answer never retires its pool");
});

test("a cancel during a send, or between sends, stops everything and sends nothing more", async () => {
  const during = new AbortController();
  const a = stallHarness({ cancel: during });
  await a.clock.advance(0);
  a.transport.sends[0].upload(100, 600);
  await a.clock.advance(3_000);
  during.abort();
  assert.deepEqual((await a.result).value, { cancelled: true });
  await a.clock.advance(60_000);
  assert.equal(a.transport.sends.length, 1);
  assert.deepEqual(a.stalls(), [], "a cancel is never a stall");

  // The cancel lands while the stalled send is being replaced.
  const between = new AbortController();
  const b = stallHarness({
    cancel: between,
    onLog: ({ message }) => {
      if (message === "Transcription request stalled") between.abort();
    },
  });
  await b.clock.advance(9_000);
  assert.deepEqual((await b.result).value, { cancelled: true });
  await b.clock.advance(60_000);
  assert.equal(b.transport.sends.length, 1, "no replacement after the cancel");
});

test("local and self-hosted servers never get a stall watch", async () => {
  const h = stallHarness({ local: true, deadlines: [60_000, 60_000] });
  await h.clock.advance(0);
  h.transport.sends[0].upload(100, 600);
  await h.clock.advance(59_000);
  assert.equal(h.transport.sends.length, 1, "no replacement however long it sits");
  // The deadline still fires, and its one retry goes out on a fresh pool.
  await h.clock.advance(2_000);
  assert.equal(h.transport.sends.length, 2);
  assert.equal(h.transport.sends[1].partition, "ow-test-stt-b");
  assert.deepEqual(h.stalls(), []);
});

test("the send cap and the deadlines bound a request that stalls every time", async () => {
  const usage = memoryUsageLedger();
  const h = stallHarness({
    deadlines: [30_000, 45_000],
    closesEnd: true,
    usage: speechOperation(usage),
  });
  await h.clock.advance(120_000);
  const { error } = await h.result;
  assert.equal(error.code, "PROVIDER_TIMEOUT");
  assert.equal(h.transport.sends.length, MAX_SENDS);
  assert.ok(h.elapsed() <= 30_000 + 45_000, `within both deadlines: ${h.elapsed()} ms`);
  const stalls = h.stalls().map(({ meta }) => [meta.attempt, meta.replacing, meta.retrying]);
  // Replacements while 8 s of the first deadline are left, then the timeout
  // retry's deadline, until the cap.
  assert.deepEqual(stalls, [
    [1, true, true],
    [2, true, true],
    [3, false, true],
    [4, true, true],
    [5, true, true],
    [6, true, true],
    [7, true, true],
    [8, false, false],
  ]);
  assert.equal(new Set(h.transport.sends.map((send) => send.partition)).size > 1, true);
  assert.equal(usage.list().length, MAX_SENDS);
  assert.ok(usage.list().every((row) => row.transport === "timeout" && row.code === "STALLED"));
});

test("a timed-out send's retry never waits for its pool's close", async () => {
  // A transport without upload progress: only the deadline can end a send.
  const sent = [];
  const h = stallHarness({
    deadlines: [20_000, 30_000],
    fetchOn: (name, _url, init) => {
      sent.push(name);
      return sent.length === 1 ? silent(init.signal) : Promise.resolve(jsonAnswer("on time"));
    },
  });
  await h.clock.advance(20_000);
  const { value } = await h.result;
  assert.equal(JSON.parse(value.body).text, "on time");
  assert.deepEqual(sent, ["ow-test-stt", "ow-test-stt-b"]);
  assert.deepEqual(h.closes, ["ow-test-stt"], "closing, and never awaited");
  assert.deepEqual(h.pools.states(), { "ow-test-stt": "closing", "ow-test-stt-b": "ready" });
  assert.equal(h.elapsed(), 20_000, "the retry went out the moment the deadline fired");
});

test("rate-limit retries keep their pool and their waits", async () => {
  const sent = [];
  const answers = [rateLimited({ "retry-after": "1" }), () => jsonAnswer("after the limit")];
  const h = stallHarness({
    fetchOn: (name) => {
      sent.push(name);
      return Promise.resolve(answers[sent.length - 1]());
    },
  });
  await h.clock.advance(999);
  assert.equal(sent.length, 1, "the provider's second first");
  await h.clock.advance(1);
  const { value } = await h.result;
  assert.equal(value.attempts, 2);
  assert.deepEqual(sent, ["ow-test-stt", "ow-test-stt"], "the connection answered: same pool");
  assert.deepEqual(h.closes, []);
});

test("History's runner takes an upload's cancel into every send", async () => {
  const cancel = new AbortController();
  const fetched = [];
  const pending = runHistoryTranscriptionRequest({
    request: request(),
    getPool: () => ({
      fetch: (_url, init) => {
        fetched.push(init);
        return silent(init.signal);
      },
      closeAllConnections: async () => {},
    }),
    cancelSignal: cancel.signal,
    logger: null,
    env: {},
  });
  while (fetched.length === 0) await new Promise((resolve) => setImmediate(resolve));
  cancel.abort();
  assert.deepEqual(await pending, { cancelled: true });
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].signal.aborted, true, "the send itself was aborted");
});

test("the provider's own processing time is recorded only from its documented header", async () => {
  const usage = memoryUsageLedger();
  const answers = [
    () =>
      new Response(JSON.stringify({ text: "timed" }), {
        status: 200,
        headers: { "content-type": "application/json", "openai-processing-ms": "640" },
      }),
    () =>
      new Response(JSON.stringify({ text: "untimed" }), {
        status: 200,
        headers: { "content-type": "application/json", "x-processing-ms": "999" },
      }),
  ];
  for (const answer of answers) {
    const reply = await runTranscriptionRequest({
      request: request(),
      fetch: async () => answer(),
      usage: speechOperation(usage),
    });
    assert.equal(reply.headers["openai-processing-ms"], undefined, "it never crosses IPC");
  }
  const [timed, untimed] = usage.list();
  assert.equal(timed.server_ms, 640);
  assert.ok(Number.isInteger(timed.headers_ms));
  assert.equal(untimed.server_ms ?? null, null, "only a documented header counts");
});
