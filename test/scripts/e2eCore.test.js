const test = require("node:test");
const assert = require("node:assert/strict");

// The e2e harness's pure decisions (scripts/e2e/core.js): which routes run with
// which settings, how a saved dictation is judged, which log lines count, and
// what the run reports. The live part (scripts/e2e/run.js) is exercised by
// `npm run e2e` itself.

const core = require("../../scripts/e2e/core.js");

const ENDPOINT = "https://example-speech.cognitiveservices.azure.com";

test("arguments pick routes, an endpoint and a model; anything else is refused", () => {
  assert.deepEqual(core.parseArgs([]), {
    routes: null,
    azureEndpoint: null,
    openrouterModel: null,
    help: false,
  });
  const parsed = core.parseArgs([
    "--routes",
    "stub-401,azure-copilot",
    `--azure-endpoint=${ENDPOINT}`,
    "--openrouter-model",
    "vendor/model",
  ]);
  assert.equal(parsed.routes, "stub-401,azure-copilot");
  assert.equal(parsed.azureEndpoint, ENDPOINT);
  assert.equal(parsed.openrouterModel, "vendor/model");
  assert.equal(core.parseArgs(["-h"]).help, true);
  assert.throws(() => core.parseArgs(["--routes"]), /needs a value/);
  assert.throws(() => core.parseArgs(["--hotkey", "F1"]), /unknown option --hotkey/);
});

test("routes run in the canonical order, the failing stub last; unknown names are refused", () => {
  assert.deepEqual(core.selectRoutes(null), [...core.ROUTE_IDS]);
  assert.deepEqual(core.selectRoutes("all"), [...core.ROUTE_IDS]);
  assert.equal(core.ROUTE_IDS.at(-1), "stub-401");
  assert.deepEqual(core.selectRoutes("stub-401, azure-copilot"), ["azure-copilot", "stub-401"]);
  assert.throws(() => core.selectRoutes("azure-copilot,nope"), /unknown route\(s\): nope/);
});

test("transcripts are compared as lowercase words without punctuation", () => {
  assert.deepEqual(core.normalizeWords("Um, so — the report's READY!"), [
    "um",
    "so",
    "the",
    "reports",
    "ready",
  ]);
  assert.deepEqual(core.normalizeWords(""), []);
});

test("word recall ignores fillers and counts each expected word as often as it's expected", () => {
  assert.equal(core.wordRecall(core.SENTENCE, core.SENTENCE), 1);
  const withoutFillers = core.SENTENCE.replace(/\b(um|uh),?\s*/gi, "");
  assert.equal(core.wordRecall(core.SENTENCE, withoutFillers), 1, "fillers may be dropped");
  assert.equal(core.wordRecall("the cat and the dog", "the cat and dog"), 0.8);
  assert.equal(core.wordRecall("one two three four five", "one two"), 0.4);
  assert.equal(core.wordRecall("", "anything"), 1);
});

test("the sentence is long enough to score and has fillers for cleanup to remove", () => {
  const words = core.normalizeWords(core.SENTENCE);
  assert.ok(words.length >= 18 && words.length <= 32, `${words.length} words`);
  for (const filler of core.FILLERS) assert.ok(words.includes(filler), filler);
});

test("the dictation key is one nobody presses, never Stable's", () => {
  assert.equal(core.pickDictationKey("Control+`"), "F23");
  assert.equal(core.pickDictationKey(undefined), "F23");
  assert.equal(core.pickDictationKey("f23"), "F24");
});

test("the profile's .env: hidden start, one hotkey, tap mode, Cloud off, debug logs", () => {
  const text = core.envFileText({ dictationKey: "F23", copilotLogin: "octocat" });
  const env = core.parseEnvFile(text);
  assert.deepEqual(env, {
    DICTATION_KEY: "F23",
    ACTIVATION_MODE: "tap",
    START_MINIMIZED: "true",
    OPENWHISPR_CLOUD_DISABLED: "true",
    OPENWHISPR_LOG_LEVEL: "debug",
    GITHUB_COPILOT_LOGIN: "octocat",
  });
  for (const slot of ["VOICE_AGENT_KEY", "TRANSLATION_KEY", "MEETING_KEY", "REVIEW_KEY"]) {
    assert.ok(!(slot in env), `${slot} stays unset`);
  }
  assert.ok(
    !("GITHUB_COPILOT_LOGIN" in core.parseEnvFile(core.envFileText({ dictationKey: "F23" })))
  );
});

test("dotenv lines are read with quotes stripped and comments skipped", () => {
  assert.deepEqual(core.parseEnvFile("# comment\nA=1\nB=\"two words\"\n  C = 'x'\nnot a line\n"), {
    A: "1",
    B: "two words",
    C: "x",
  });
});

test("every route runs silent, hidden and pasteless, with history kept", () => {
  const base = core.baseSettings({ dictationKey: "F23" });
  assert.equal(base.onboardingCompleted, "true");
  assert.equal(base.startMinimized, "true");
  assert.equal(base.autoPasteEnabled, "false");
  assert.equal(base.keepTranscriptionInClipboard, "false");
  assert.equal(base.audioCuesEnabled, "false");
  assert.equal(base.pauseMediaOnDictation, "false");
  assert.equal(base.notificationsEnabled, "false");
  assert.equal(base.meetingProcessDetection, "false");
  assert.equal(base.dataRetentionEnabled, "true");
  assert.equal(base.dictationKey, "F23");
  assert.equal(base.activationMode, "tap");
  assert.ok(Object.values(base).every((value) => typeof value === "string"));
});

test("azure-copilot uses Stable's Copilot cleanup model, else the Copilot default", () => {
  const stable = { cleanupProvider: "copilot", cleanupModel: "gpt-6-luna" };
  const plan = core.routePlan("azure-copilot", { azureEndpoint: ENDPOINT, stableSettings: stable });
  assert.deepEqual(plan.stt, { provider: "azure-speech", model: "MAI-Transcribe-2" });
  assert.deepEqual(plan.cleanup, { provider: "copilot", model: "gpt-6-luna" });
  assert.deepEqual(plan.secrets, ["AZURE_SPEECH_API_KEY", "GITHUB_COPILOT_TOKEN"]);
  assert.equal(plan.settings.cloudTranscriptionProvider, "azure-speech");
  assert.equal(plan.settings.azureSpeechEndpoint, ENDPOINT);
  assert.equal(plan.settings.cleanupProvider, "copilot");
  assert.equal(plan.settings.useCleanupModel, "true");
  assert.ok(
    !JSON.stringify({ ...plan, settings: null }).includes(ENDPOINT),
    "only settings carry it"
  );

  const other = core.routePlan("azure-copilot", {
    stableSettings: { cleanupProvider: "openai", cleanupModel: "gpt-x" },
  });
  assert.equal(other.cleanup.model, core.DEFAULTS.copilotCleanupModel);
});

test("groq-openrouter, parakeet-local and stub-401 configure their own providers", () => {
  const groq = core.routePlan("groq-openrouter", {});
  assert.deepEqual(groq.stt, { provider: "groq", model: "whisper-large-v3" });
  assert.equal(groq.cleanup.provider, "openrouter");
  assert.equal(groq.cleanup.model, core.DEFAULTS.openrouterModel);
  assert.equal(
    core.routePlan("groq-openrouter", { openrouterModel: "vendor/cheap" }).cleanup.model,
    "vendor/cheap"
  );

  const parakeet = core.routePlan("parakeet-local", { parakeetModel: "parakeet-tdt-0.6b-v3" });
  assert.deepEqual(parakeet.stt, { provider: "local-parakeet", model: "parakeet-tdt-0.6b-v3" });
  assert.equal(parakeet.cleanup, null);
  assert.equal(parakeet.settings.useLocalWhisper, "true");
  assert.equal(parakeet.settings.localTranscriptionProvider, "nvidia");
  assert.equal(parakeet.settings.useCleanupModel, "false");
  assert.deepEqual(parakeet.secrets, []);

  const stub = core.routePlan("stub-401", { stubBaseUrl: "http://127.0.0.1:4000/v1" });
  assert.equal(stub.expectFailure, true);
  assert.equal(stub.settings.cloudTranscriptionProvider, "custom");
  assert.equal(stub.settings.cloudTranscriptionBaseUrl, "http://127.0.0.1:4000/v1");
  assert.equal(stub.settings.useCleanupModel, "false");
  assert.throws(() => core.routePlan("nope"), /unknown route/);
});

test("the Parakeet model is Stable's when downloaded, else the first preferred one", () => {
  const downloaded = ["nemotron-speech-streaming-en-0.6b", "parakeet-tdt-110m-en"];
  assert.equal(
    core.pickParakeetModel({ downloaded, stableChoice: "parakeet-tdt-110m-en" }),
    "parakeet-tdt-110m-en"
  );
  assert.equal(
    core.pickParakeetModel({ downloaded, stableChoice: "parakeet-tdt-0.6b-v3" }),
    "nemotron-speech-streaming-en-0.6b"
  );
  assert.equal(core.pickParakeetModel({ downloaded: ["custom-model"] }), "custom-model");
  assert.equal(core.pickParakeetModel({ downloaded: [] }), null);
});

const groqPlan = () => core.routePlan("groq-openrouter", {});

function okDictation(overrides = {}) {
  return {
    item: { status: "completed", rawText: core.SENTENCE, text: "Cleaned.", hasAudio: true },
    steps: [
      { kind: "stt", outcome: "ok", provider: "groq", model: "whisper-large-v3", ms: 500 },
      { kind: "glossary", outcome: "ok", provider: null, model: null, ms: 0 },
      {
        kind: "cleanup",
        outcome: "ok",
        provider: "openrouter",
        model: core.DEFAULTS.openrouterModel,
        ms: 1500,
      },
    ],
    totalMs: 2100,
    logProblems: [],
    ...overrides,
  };
}

test("a completed dictation on the configured providers with the words passes", () => {
  const verdict = core.evaluateDictation(groqPlan(), okDictation());
  assert.equal(verdict.pass, true, verdict.reason);
  assert.equal(verdict.reason, "ok");
  assert.equal(verdict.sttMs, 500);
  assert.equal(verdict.cleanupMs, 1500);
  assert.equal(verdict.totalMs, 2100);
  assert.equal(verdict.recall, 1);
  const noted = core.evaluateDictation(groqPlan(), okDictation({ logNotes: ["slow answer"] }));
  assert.equal(noted.reason, "ok (slow answer)");
});

test("an unreachable or 5xx provider fails as 'provider unavailable', apart from pipeline failures", () => {
  const down = core.evaluateDictation(
    groqPlan(),
    okDictation({ item: { status: "failed", errorCode: "PROVIDER_UNAVAILABLE", hasAudio: true } })
  );
  assert.equal(down.pass, false);
  assert.equal(down.reason, "provider unavailable: speech-to-text (PROVIDER_UNAVAILABLE)");

  const auth = core.evaluateDictation(
    groqPlan(),
    okDictation({ item: { status: "failed", errorCode: "PROVIDER_AUTH_FAILED" } })
  );
  assert.equal(auth.reason, "row failed (PROVIDER_AUTH_FAILED)");

  const base = okDictation();
  const cleanupDown = core.evaluateDictation(groqPlan(), {
    ...base,
    steps: base.steps.map((s) =>
      s.kind === "cleanup"
        ? { ...s, outcome: "failed", detail: { failure: { code: "PROVIDER_UNREACHABLE" } } }
        : s
    ),
  });
  assert.equal(cleanupDown.reason, "provider unavailable: cleanup (PROVIDER_UNREACHABLE)");

  const cleanupBroken = core.evaluateDictation(groqPlan(), {
    ...base,
    steps: base.steps.map((s) =>
      s.kind === "cleanup" ? { ...s, outcome: "fallback", errorCode: "CLEANUP_OUTPUT_INVALID" } : s
    ),
  });
  assert.equal(cleanupBroken.reason, "cleanup step fallback (CLEANUP_OUTPUT_INVALID)");
});

test("the wrong provider or model, too few words, or a missing step fails", () => {
  const base = okDictation();
  const wrongModel = core.evaluateDictation(groqPlan(), {
    ...base,
    steps: base.steps.map((s) =>
      s.kind === "stt" ? { ...s, model: "whisper-large-v3-turbo" } : s
    ),
  });
  assert.match(
    wrongModel.reason,
    /speech-to-text ran groq\/whisper-large-v3-turbo \(ok\), expected groq\/whisper-large-v3/
  );

  const fewWords = core.evaluateDictation(groqPlan(), {
    ...base,
    item: { ...base.item, rawText: "the quarterly report" },
  });
  assert.equal(fewWords.pass, false);
  assert.match(fewWords.reason, /raw transcript has \d+% of the words \(needs 80%\)/);

  const noCleanup = core.evaluateDictation(groqPlan(), {
    ...base,
    steps: base.steps.filter((s) => s.kind !== "cleanup"),
  });
  assert.equal(noCleanup.reason, "no cleanup step recorded");

  const noStt = core.evaluateDictation(groqPlan(), { ...base, steps: [] });
  assert.equal(noStt.reason, "no speech-to-text step recorded");

  assert.equal(
    core.evaluateDictation(groqPlan(), { item: null, timedOut: true }).reason,
    "no History row within the time limit"
  );
  assert.equal(
    core.evaluateDictation(groqPlan(), { item: null, endedWithoutRow: true }).reason,
    "the dictation ended without a History row (cancelled, or nothing heard)"
  );
});

test("a route with cleanup off fails if cleanup ran", () => {
  const plan = core.routePlan("parakeet-local", { parakeetModel: "m" });
  const steps = [
    { kind: "stt", outcome: "ok", provider: "local-parakeet", model: "m", ms: 0 },
    { kind: "cleanup", outcome: "ok", provider: "openai", model: "x", ms: 10 },
  ];
  const item = { status: "completed", rawText: core.SENTENCE };
  assert.match(
    core.evaluateDictation(plan, { item, steps }).reason,
    /cleanup ran .* though it is off/
  );
  assert.equal(core.evaluateDictation(plan, { item, steps: steps.slice(0, 1) }).pass, true);
});

test("the 401 stub passes only as a failed row with its recording, a card and a stub call", () => {
  const plan = core.routePlan("stub-401", { stubBaseUrl: "http://127.0.0.1:1/v1" });
  const failed = {
    item: { status: "failed", errorCode: "PROVIDER_AUTH_FAILED", hasAudio: true },
    steps: [],
    errorCardText: "Transcription failed",
    stubHits: 1,
    logProblems: [],
  };
  const verdict = core.evaluateDictation(plan, failed);
  assert.equal(verdict.pass, true, verdict.reason);
  assert.equal(verdict.reason, "failed as expected (PROVIDER_AUTH_FAILED)");
  assert.equal(
    core.evaluateDictation(plan, { ...failed, item: { ...failed.item, hasAudio: false } }).reason,
    "the failed row did not keep its recording"
  );
  assert.equal(
    core.evaluateDictation(plan, { ...failed, errorCardText: null }).reason,
    "no dictation error card in the dictation window"
  );
  assert.equal(
    core.evaluateDictation(plan, { ...failed, stubHits: 0 }).reason,
    "the stub server was never called"
  );
  assert.equal(
    core.evaluateDictation(plan, { ...failed, item: { status: "completed" } }).reason,
    "expected a failed row, got completed"
  );
});

test("the 429 stub: rate-limits once with Retry-After: 1, then answers with the sentence", () => {
  const urls = core.stubBaseUrls(4000);
  assert.deepEqual(urls, {
    stubBaseUrl: "http://127.0.0.1:4000/v1",
    stubRateLimitedBaseUrl: "http://127.0.0.1:4000/rate-limited/v1",
    stubStallBaseUrl: "http://127.0.0.1:4000/stall/v1",
  });
  const plan = core.routePlan("stub-429", urls);
  assert.equal(plan.expectFailure, false);
  assert.equal(plan.expectStubHits, 2);
  assert.deepEqual(plan.stt, { provider: "custom", model: "whisper-1" });
  assert.equal(plan.cleanup, null);
  assert.equal(plan.settings.cloudTranscriptionBaseUrl, "http://127.0.0.1:4000/rate-limited/v1");
  assert.equal(plan.settings.useCleanupModel, "false");
  // stub-401 keeps its own server on the same port.
  assert.equal(
    core.routePlan("stub-401", urls).settings.cloudTranscriptionBaseUrl,
    "http://127.0.0.1:4000/v1"
  );

  const path = "/rate-limited/v1/audio/transcriptions";
  const first = core.stubAnswer({ path, rateLimitedHit: 1 });
  assert.equal(first.status, 429);
  assert.equal(first.headers["retry-after"], "1");
  assert.equal(JSON.parse(first.body).error.code, "rate_limit_exceeded");
  const second = core.stubAnswer({ path, rateLimitedHit: 2 });
  assert.equal(second.status, 200);
  assert.equal(JSON.parse(second.body).text, core.SENTENCE);
  assert.equal(core.stubAnswer({ path, rateLimitedHit: 3 }).status, 429, "a rerun starts over");
  assert.equal(core.stubAnswer({ path: "/v1/audio/transcriptions" }).status, 401);
});

test("the 429 stub passes only as a completed row after exactly the 429 and one retry", () => {
  const plan = core.routePlan("stub-429", core.stubBaseUrls(1));
  const completed = {
    item: { status: "completed", rawText: core.SENTENCE, text: core.SENTENCE, hasAudio: true },
    steps: [{ kind: "stt", outcome: "ok", provider: "custom", model: "whisper-1", ms: 1100 }],
    stubHits: 2,
    logProblems: [],
  };
  const verdict = core.evaluateDictation(plan, completed);
  assert.equal(verdict.pass, true, verdict.reason);
  assert.equal(verdict.reason, "ok");
  assert.equal(
    core.evaluateDictation(plan, { ...completed, stubHits: 1 }).reason,
    "the stub answered 1 speech-to-text request(s), expected 2"
  );
  assert.equal(
    core.evaluateDictation(plan, {
      ...completed,
      item: { status: "failed", errorCode: "PROVIDER_RATE_LIMITED", hasAudio: true },
    }).reason,
    "row failed (PROVIDER_RATE_LIMITED)"
  );

  // Main's retried rate limit is expected on this route only; a 429 it gave up on isn't.
  const retried = [
    "[2026-11-12T01:00:00.000Z] [WARN][transcription] Transcription request rate-limited {",
    '  "attempt": 1,',
    '  "retrying": true',
    "}",
  ].join("\n");
  assert.deepEqual(core.scanLog(retried, { routeId: "stub-429" }).problems, []);
  assert.equal(core.scanLog(retried, { routeId: "groq-openrouter" }).problems.length, 1);
  const gaveUp = retried.replace('"retrying": true', '"retrying": false');
  assert.equal(core.scanLog(gaveUp, { routeId: "stub-429" }).problems.length, 1);
});

test("the stall stub: reads the first send and never answers, then answers the replacement", () => {
  const urls = core.stubBaseUrls(4000);
  const plan = core.routePlan("stub-stall", urls);
  assert.equal(plan.expectFailure, false);
  assert.equal(plan.expectStubHits, 2);
  assert.equal(plan.expectStallReplacement, true);
  assert.deepEqual(plan.stt, { provider: "custom", model: "whisper-1" });
  assert.equal(plan.settings.cloudTranscriptionBaseUrl, "http://127.0.0.1:4000/stall/v1");
  assert.equal(plan.settings.useCleanupModel, "false");
  assert.ok(
    core.ROUTE_IDS.indexOf("stub-stall") < core.ROUTE_IDS.indexOf("stub-401"),
    "the failing stub stays last"
  );

  const path = "/stall/v1/audio/transcriptions";
  assert.deepEqual(core.stubAnswer({ path, stallHit: 1 }), { silent: true });
  const second = core.stubAnswer({ path, stallHit: 2 });
  assert.equal(second.status, 200);
  assert.equal(JSON.parse(second.body).text, core.SENTENCE);
  assert.deepEqual(core.stubAnswer({ path, stallHit: 3 }), { silent: true }, "a rerun starts over");
});

const STALLED_LOG = [
  "[2026-11-15T18:00:00.000Z] [WARN][transcription] Transcription request stalled {",
  '  "endpoint": "http://127.0.0.1:4000/stall/v1/audio/transcriptions",',
  '  "attempt": 1,',
  '  "deadlineMs": 21031,',
  '  "elapsedMs": 13012,',
  '  "bytesSent": 351204,',
  '  "reason": "no-answer",',
  '  "uploadedBytes": 351204,',
  '  "pool": "ow-dictation-stt",',
  '  "replacing": true,',
  '  "retrying": true',
  "}",
].join("\n");

test("the stall stub passes only when the replacement beat the first send's deadline", () => {
  const plan = core.routePlan("stub-stall", core.stubBaseUrls(1));
  assert.deepEqual(core.stallFromLog(STALLED_LOG), {
    replacedAfterMs: 13012,
    firstDeadlineMs: 21031,
    reason: "no-answer",
  });
  assert.equal(core.stallFromLog("nothing here"), null);

  const completed = {
    item: { status: "completed", rawText: core.SENTENCE, text: core.SENTENCE, hasAudio: true },
    steps: [{ kind: "stt", outcome: "ok", provider: "custom", model: "whisper-1", ms: 13900 }],
    stubHits: 2,
    logProblems: core.scanLog(STALLED_LOG, { routeId: "stub-stall" }).problems,
    stall: core.stallFromLog(STALLED_LOG),
  };
  assert.deepEqual(completed.logProblems, [], "the stall it got past is expected here");
  const verdict = core.evaluateDictation(plan, completed);
  assert.equal(verdict.pass, true, verdict.reason);
  assert.equal(verdict.reason, "ok (replaced after 13.0 s, deadline 21.0 s)");

  assert.equal(
    core.evaluateDictation(plan, { ...completed, stall: null }).reason,
    "the stub never saw the replacement of its silent send"
  );
  assert.equal(
    core.evaluateDictation(plan, {
      ...completed,
      stall: { replacedAfterMs: 21031, firstDeadlineMs: 21031 },
    }).reason,
    "the replacement went out after 21.0 s, not before the first send's 21.0 s deadline"
  );
  assert.equal(
    core.evaluateDictation(plan, { ...completed, stubHits: 3 }).reason,
    "the stub answered 3 speech-to-text request(s), expected 2"
  );
  // Elsewhere a stall is a problem worth seeing.
  assert.equal(core.scanLog(STALLED_LOG, { routeId: "azure-copilot" }).problems.length, 1);
});

test("a dictation is under way while the pill records or thinks (processing), not at rest", () => {
  for (const state of ["recording", "thinking", "processing"]) {
    assert.equal(core.isPillBusy(state), true, state);
  }
  for (const state of ["idle", "hover", "unavailable", "nothing-heard", null]) {
    assert.equal(core.isPillBusy(state), false, String(state));
  }
  assert.equal(core.isPillProcessing("thinking"), true, "the pill thinks while it's processed");
  assert.equal(core.isPillProcessing("recording"), false);
});

const LOG = [
  "[2026-11-12T01:00:00.000Z] [INFO][audio] Recording started {",
  '  "ms": 1',
  "}",
  "[2026-11-12T01:00:01.000Z] [WARN][copilot] Slow Copilot request {",
  '  "ms": 12000',
  "}",
  "[2026-11-12T01:00:02.000Z] [ERROR][performance][renderer] Pipeline failed {",
  '  "error": "Your server rejected the API key."',
  "}",
  "[2026-11-12T01:00:03.000Z] [WARN][meeting] something new",
].join("\n");

test("log entries keep their continuation lines", () => {
  const entries = core.parseLogEntries(LOG);
  assert.deepEqual(
    entries.map((e) => e.level),
    ["INFO", "WARN", "ERROR", "WARN"]
  );
  assert.match(entries[2].text, /rejected the API key/);
});

test("the log scan reports unknown warnings, notes known noise and allows a route's own failure", () => {
  const groq = core.scanLog(LOG, { routeId: "groq-openrouter" });
  assert.deepEqual(
    groq.problems.map((e) => e.level),
    ["ERROR", "WARN"]
  );
  assert.deepEqual(groq.notes, ["slow Copilot answer"]);
  const stub = core.scanLog(LOG, { routeId: "stub-401" });
  assert.deepEqual(
    stub.problems.map((e) => e.text),
    ["[2026-11-12T01:00:03.000Z] [WARN][meeting] something new"]
  );
  assert.ok(core.LOG_NOISE.every((entry) => entry.why && entry.pattern instanceof RegExp));

  // The test app never registers Esc (OPENWHISPR_NO_GLOBAL_CANCEL_HOTKEY), so any
  // hotkey failure in its log is a problem.
  const hotkeyFailed = [
    "[2026-11-12T02:45:59.475Z] [ERROR][hotkey] ERROR: Failed to register hotkey {",
    '  "error": "Escape",',
    '  "reason": "registration_failed"',
    "}",
    "[2026-11-12T02:46:00.000Z] [ERROR][hotkey] ERROR: Failed to register hotkey {",
    '  "error": "F23",',
    "}",
  ].join("\n");
  const scannedHotkeys = core.scanLog(hotkeyFailed, { routeId: "azure-copilot" });
  assert.deepEqual(scannedHotkeys.notes, []);
  assert.equal(scannedHotkeys.problems.length, 2);

  const timing = (ms) =>
    [
      "[2026-11-12T02:50:09.565Z] [WARN][performance] Event loop stalled {",
      '  "process": "main",',
      `  "stallMs": ${ms}`,
      "}",
      "[2026-11-12T02:50:09.643Z] [WARN][audio][renderer] Slow dictation start {",
      `  "recordingStartedAfterKeyMs": ${ms + 278}`,
      "}",
    ].join("\n");
  const mild = core.scanLog(timing(1054), { routeId: "groq-openrouter" });
  assert.deepEqual(mild.problems, []);
  assert.deepEqual(mild.notes, ["slow start or stall logged"]);
  const severe = core.scanLog(timing(5000), { routeId: "groq-openrouter" });
  assert.equal(severe.problems.length, 2, "over 3 s a stall or a slow start fails");

  const failing = core.evaluateDictation(groqPlan(), okDictation({ logProblems: groq.problems }));
  assert.equal(failing.pass, false);
  assert.match(failing.reason, /^2 warn\/error log line\(s\): .*Pipeline failed \{$/);
});

test("secrets and their hosts never reach output", () => {
  const text = `POST ${ENDPOINT}/speechtotext/transcriptions:transcribe host=example-speech.cognitiveservices.azure.com`;
  const out = core.redact(text, [ENDPOINT, null]);
  assert.ok(!out.includes("example-speech"));
  assert.equal(out, "POST <redacted>/speechtotext/transcriptions:transcribe host=<redacted>");
  assert.equal(core.redact("nothing here", []), "nothing here");
});

test("safety snapshots name what changed; exit codes follow the run", () => {
  assert.deepEqual(
    core.changedSnapshotItems(
      { clipboard: "a", runKey: "b", cliBridgeFile: "<missing>" },
      { clipboard: "a", runKey: "c", cliBridgeFile: "<missing>" }
    ),
    ["runKey"]
  );
  const pass = [{ status: "pass" }, { status: "skip" }];
  assert.equal(core.exitCodeFor({ setupFailed: false, results: pass, safetyChanged: false }), 0);
  assert.equal(
    core.exitCodeFor({
      setupFailed: false,
      results: [...pass, { status: "fail" }],
      safetyChanged: false,
    }),
    1
  );
  assert.equal(core.exitCodeFor({ setupFailed: false, results: pass, safetyChanged: true }), 1);
  assert.equal(core.exitCodeFor({ setupFailed: true, results: pass, safetyChanged: false }), 2);
});

test("a changed clipboard fails only when it holds the dictation; anything else always fails", () => {
  const cleaned =
    "The quarterly report is almost ready. I will send the final numbers to Maria on Thursday morning, before the budget meeting.";
  assert.deepEqual(core.classifySafetyChanges(["clipboard"], { clipboardAfter: cleaned }), {
    failing: ["clipboard"],
    others: [],
  });
  assert.deepEqual(
    core.classifySafetyChanges(["clipboard", "runKey"], { clipboardAfter: "a link I copied" }),
    { failing: ["runKey"], others: ["clipboard"] }
  );
  assert.deepEqual(core.classifySafetyChanges(["cliBridgeFile"]), {
    failing: ["cliBridgeFile"],
    others: [],
  });
  assert.deepEqual(core.classifySafetyChanges([]), { failing: [], others: [] });
});

test("the table lists each route with its timings and reason", () => {
  const table = core.formatTable([
    {
      route: "groq-openrouter",
      status: "pass",
      sttMs: 508.4,
      cleanupMs: 1492,
      totalMs: 2087,
      reason: "ok",
    },
    {
      route: "parakeet-local",
      status: "skip",
      sttMs: null,
      cleanupMs: null,
      totalMs: null,
      reason: "no model",
    },
  ]);
  const lines = table.split("\n");
  assert.match(lines[0], /^route\s+result\s+stt ms\s+cleanup ms\s+total ms\s+reason$/);
  assert.match(lines[1], /^groq-openrouter\s+pass\s+508\s+1492\s+2087\s+ok$/);
  assert.match(lines[2], /^parakeet-local\s+skip\s+-\s+-\s+-\s+no model$/);
});
