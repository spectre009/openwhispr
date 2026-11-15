// Pure decisions for scripts/e2e/run.js (the `npm run e2e` dictation check), kept
// free of processes, the network and the file system so they can be unit-tested
// (test/scripts/e2eCore.test.js): routes, settings, scoring, row and step checks,
// log scanning, safety snapshots and the report.

const ROUTE_IDS = Object.freeze([
  "azure-copilot",
  "groq-openrouter",
  "parakeet-local",
  "stub-429",
  "stub-stall",
  "stub-401",
]);

// About 10 s of speech, with fillers ("um", "uh") for cleanup to remove. Scoring
// ignores the fillers: speech-to-text models drop them as often as not.
const SENTENCE =
  "Um, so the quarterly report is, uh, almost ready. I will send the final numbers to " +
  "Maria on Thursday morning, before the budget meeting.";
const FILLERS = Object.freeze(["um", "uh"]);
const MIN_WORD_RECALL = 0.8;

const DEFAULTS = Object.freeze({
  copilotCleanupModel: "claude-haiku-5.5",
  groqModel: "whisper-large-v3",
  openrouterModel: "google/gemini-3.1-flash-lite",
  stubModel: "whisper-1",
  dictationKey: "F23",
  spareDictationKey: "F24",
});

// Local Parakeet models in the order the harness prefers them when Stable's own
// choice isn't downloaded.
const PARAKEET_PREFERENCE = Object.freeze([
  "parakeet-tdt-0.6b-v3",
  "nemotron-speech-streaming-en-0.6b",
  "parakeet-tdt-110m-en",
  "parakeet-unified-en-0.6b",
]);

// Errors that mean the provider itself didn't answer usefully (5xx, unreachable,
// silent): still a failure, but not the pipeline's.
const PROVIDER_UNAVAILABLE_CODES = new Set([
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_UNREACHABLE",
  "PROVIDER_NO_RESPONSE",
  "PROVIDER_TIMEOUT",
  "COPILOT_TIMEOUT",
]);

// Known warn/error log lines that say nothing about whether the dictation works.
// Each entry: why it is noise, its pattern, an optional `accept(text)` that must
// also hold, and the note the route's result shows for it.
const LOG_NOISE = Object.freeze([
  {
    // The Copilot SDK sometimes takes ~12 s to answer one request (seen in Stable's
    // own log too, 2026-11-11); the cleanup column shows the time, so it's a note.
    why: "a slow Copilot answer is provider latency, shown as cleanup ms",
    pattern: /\[WARN\]\[copilot\] Slow Copilot request/,
    note: "slow Copilot answer",
  },
  {
    // Timing warnings follow the machine's load (the user works during a run):
    // seen once at a route's first dictation, a 1 s main-process stall and a
    // 1.3 s microphone start. Up to 3 s they're notes (the timings are in the
    // table); a longer one still fails.
    why: "load-dependent timing warnings up to 3 s",
    pattern:
      /\[WARN\]\[performance\](\[\w+\])? Event loop stalled|\[WARN\]\[audio\]\[renderer\] Slow dictation start/,
    accept: (text) => {
      const ms = /"(?:stallMs|recordingStartedAfterKeyMs)":\s*(\d+)/.exec(text);
      return Boolean(ms) && Number(ms[1]) <= 3000;
    },
    note: "slow start or stall logged",
  },
]);

// Lines a route expects because it fails on purpose, or meets a failure it
// gets past (stub-429's rate limit, which main retries; stub-stall's silent
// first answer, which main replaces).
const ROUTE_EXPECTED_LOG = Object.freeze({
  "stub-401": [/PROVIDER_AUTH_FAILED/, /\b401\b/, /Pipeline failed[\s\S]*rejected the API key/],
  "stub-429": [/Transcription request rate-limited[\s\S]*"retrying": true/],
  "stub-stall": [/Transcription request stalled[\s\S]*"retrying": true/],
});

// The local stub's speech-to-text servers on one port: `/v1` refuses every
// request (stub-401); `/rate-limited/v1` answers each first request of a pair
// 429 with Retry-After: 1 and the second with the sentence (stub-429);
// `/stall/v1` reads each first request of a pair whole and never answers, and
// answers the second with the sentence (stub-stall).
const STUB_RATE_LIMITED_PREFIX = "/rate-limited";
const STUB_STALL_PREFIX = "/stall";

function stubBaseUrls(port) {
  return {
    stubBaseUrl: `http://127.0.0.1:${port}/v1`,
    stubRateLimitedBaseUrl: `http://127.0.0.1:${port}${STUB_RATE_LIMITED_PREFIX}/v1`,
    stubStallBaseUrl: `http://127.0.0.1:${port}${STUB_STALL_PREFIX}/v1`,
  };
}

/**
 * The stub's answer to a speech-to-text request: `path` is the request's path,
 * `rateLimitedHit` / `stallHit` how many requests the rate-limited / stalling
 * server has had, this one included. Returns { status, headers, body }, or
 * { silent: true } for a request that gets no answer at all.
 */
function stubAnswer({ path, rateLimitedHit = 1, stallHit = 1 }) {
  const json = { "content-type": "application/json" };
  const sentence = { status: 200, headers: json, body: JSON.stringify({ text: SENTENCE }) };
  if (String(path || "").startsWith(`${STUB_STALL_PREFIX}/`)) {
    return stallHit % 2 === 1 ? { silent: true } : sentence;
  }
  if (!String(path || "").startsWith(`${STUB_RATE_LIMITED_PREFIX}/`)) {
    return {
      status: 401,
      headers: json,
      body: JSON.stringify({
        error: {
          message: "e2e stub: invalid API key",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      }),
    };
  }
  if (rateLimitedHit % 2 === 1) {
    return {
      status: 429,
      headers: { ...json, "retry-after": "1" },
      body: JSON.stringify({
        error: { message: "e2e stub: rate limit reached", code: "rate_limit_exceeded" },
      }),
    };
  }
  return sentence;
}

function parseArgs(argv) {
  const options = { routes: null, azureEndpoint: null, openrouterModel: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, null];
    const value = () => {
      if (inline !== null) return inline;
      i += 1;
      if (i >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[i];
    };
    if (flag === "--routes") options.routes = value();
    else if (flag === "--azure-endpoint") options.azureEndpoint = value();
    else if (flag === "--openrouter-model") options.openrouterModel = value();
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return options;
}

// The routes to run, in the canonical order (the failing stub last, so its error
// card never sits over a later route's start).
function selectRoutes(spec) {
  if (spec == null || spec === "" || spec === "all") return [...ROUTE_IDS];
  const wanted = spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = wanted.filter((id) => !ROUTE_IDS.includes(id));
  if (unknown.length) {
    throw new Error(`unknown route(s): ${unknown.join(", ")} (known: ${ROUTE_IDS.join(", ")})`);
  }
  return ROUTE_IDS.filter((id) => wanted.includes(id));
}

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// Share of the expected words (fillers aside) found in the transcript, each word
// counted as often as it is expected.
function wordRecall(expectedText, actualText, { ignore = FILLERS } = {}) {
  const expected = normalizeWords(expectedText).filter((w) => !ignore.includes(w));
  if (expected.length === 0) return 1;
  const available = new Map();
  for (const word of normalizeWords(actualText))
    available.set(word, (available.get(word) || 0) + 1);
  let found = 0;
  for (const word of expected) {
    const left = available.get(word) || 0;
    if (left > 0) {
      found += 1;
      available.set(word, left - 1);
    }
  }
  return found / expected.length;
}

// A dictation key nobody presses, never Stable's.
function pickDictationKey(stableKey) {
  const taken = String(stableKey || "")
    .trim()
    .toLowerCase();
  return taken === DEFAULTS.dictationKey.toLowerCase()
    ? DEFAULTS.spareDictationKey
    : DEFAULTS.dictationKey;
}

// The throwaway profile's `.env`: no window at start, one unused hotkey, tap mode,
// Cloud off, debug logs. Values are plain words and logins, so no quoting.
function envFileText({ dictationKey, copilotLogin }) {
  const lines = [
    `DICTATION_KEY=${dictationKey}`,
    "ACTIVATION_MODE=tap",
    "START_MINIMIZED=true",
    "OPENWHISPR_CLOUD_DISABLED=true",
    "OPENWHISPR_LOG_LEVEL=debug",
  ];
  if (copilotLogin) lines.push(`GITHUB_COPILOT_LOGIN=${copilotLogin}`);
  return `${lines.join("\n")}\n`;
}

// Parse a dotenv file's plain KEY=value lines (quotes stripped).
function parseEnvFile(text) {
  const values = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    values[match[1]] = value;
  }
  return values;
}

// Settings every route shares: invisible and silent next to Stable, no paste, no
// clipboard, no media pause, no notifications or meeting prompts, onboarding done,
// local history kept, no assistant, translation or styles in the way.
function baseSettings({ dictationKey }) {
  return {
    onboardingCompleted: "true",
    hasCompletedOnboarding: "true",
    authenticationSkipped: "true",
    skipAuth: "true",
    startMinimized: "true",
    autoPasteEnabled: "false",
    keepTranscriptionInClipboard: "false",
    audioCuesEnabled: "false",
    pauseMediaOnDictation: "false",
    notificationsEnabled: "false",
    notifyMeetingDetection: "false",
    notifyCalendarReminders: "false",
    meetingProcessDetection: "false",
    dataRetentionEnabled: "true",
    dictationKey,
    activationMode: "tap",
    useDictationAgent: "false",
    useDictationTranslation: "false",
    toneStyleEnabled: "false",
    autoLearnMode: "off",
    autoUpdatesEnabled: "false",
    telemetryEnabled: "false",
    preferredLanguage: "en",
  };
}

const CLOUD_STT = {
  useLocalWhisper: "false",
  transcriptionMode: "providers",
  cloudTranscriptionMode: "byok",
};

function cleanupSettings(cleanup) {
  if (!cleanup) return { useCleanupModel: "false" };
  return {
    useCleanupModel: "true",
    cleanupMode: "providers",
    cleanupCloudMode: "byok",
    cleanupProvider: cleanup.provider,
    cleanupModel: cleanup.model,
  };
}

/**
 * What one route needs and expects. `context` carries what the harness found:
 * { azureEndpoint, stableSettings, parakeetModel, stubBaseUrl,
 * stubRateLimitedBaseUrl, stubStallBaseUrl, openrouterModel }.
 * The endpoint only ever goes into `settings`, never into anything printed.
 */
function routePlan(id, context = {}) {
  const stable = context.stableSettings || {};
  switch (id) {
    case "azure-copilot": {
      const cleanupModel =
        stable.cleanupProvider === "copilot" && stable.cleanupModel
          ? stable.cleanupModel
          : DEFAULTS.copilotCleanupModel;
      const stt = { provider: "azure-speech", model: "MAI-Transcribe-2" };
      const cleanup = { provider: "copilot", model: cleanupModel };
      return {
        id,
        title: "Azure Speech MAI-Transcribe-2 + GitHub Copilot cleanup",
        secrets: ["AZURE_SPEECH_API_KEY", "GITHUB_COPILOT_TOKEN"],
        needsAzureEndpoint: true,
        needsCopilotLogin: true,
        stt,
        cleanup,
        expectFailure: false,
        settings: {
          ...CLOUD_STT,
          cloudTranscriptionProvider: stt.provider,
          cloudTranscriptionModel: stt.model,
          azureSpeechEndpoint: context.azureEndpoint || "",
          ...cleanupSettings(cleanup),
        },
      };
    }
    case "groq-openrouter": {
      const stt = { provider: "groq", model: DEFAULTS.groqModel };
      const cleanup = {
        provider: "openrouter",
        model: context.openrouterModel || DEFAULTS.openrouterModel,
      };
      return {
        id,
        title: "Groq Whisper + OpenRouter cleanup",
        secrets: ["GROQ_API_KEY", "OPENROUTER_API_KEY"],
        stt,
        cleanup,
        expectFailure: false,
        settings: {
          ...CLOUD_STT,
          cloudTranscriptionProvider: stt.provider,
          cloudTranscriptionModel: stt.model,
          ...cleanupSettings(cleanup),
        },
      };
    }
    case "parakeet-local": {
      const stt = { provider: "local-parakeet", model: context.parakeetModel || null };
      return {
        id,
        title: "Local Parakeet (sherpa-onnx), no cleanup",
        secrets: [],
        needsParakeet: true,
        stt,
        cleanup: null,
        expectFailure: false,
        settings: {
          useLocalWhisper: "true",
          transcriptionMode: "local",
          localTranscriptionProvider: "nvidia",
          parakeetModel: stt.model || "",
          ...cleanupSettings(null),
        },
      };
    }
    case "stub-429": {
      const stt = { provider: "custom", model: DEFAULTS.stubModel };
      return {
        id,
        title: "Custom speech-to-text against a local stub that rate-limits once (Retry-After: 1)",
        secrets: [],
        needsStub: true,
        stt,
        cleanup: null,
        expectFailure: false,
        // The 429, then main's retry after the second it asked for.
        expectStubHits: 2,
        settings: {
          ...CLOUD_STT,
          cloudTranscriptionProvider: stt.provider,
          cloudTranscriptionBaseUrl: context.stubRateLimitedBaseUrl || "",
          cloudTranscriptionModel: stt.model,
          ...cleanupSettings(null),
        },
      };
    }
    case "stub-stall": {
      const stt = { provider: "custom", model: DEFAULTS.stubModel };
      return {
        id,
        title: "Custom speech-to-text against a local stub that never answers the first send",
        secrets: [],
        needsStub: true,
        stt,
        cleanup: null,
        expectFailure: false,
        // The silent first send, then main's replacement after the stall watch.
        expectStubHits: 2,
        expectStallReplacement: true,
        settings: {
          ...CLOUD_STT,
          cloudTranscriptionProvider: stt.provider,
          cloudTranscriptionBaseUrl: context.stubStallBaseUrl || "",
          cloudTranscriptionModel: stt.model,
          ...cleanupSettings(null),
        },
      };
    }
    case "stub-401": {
      const stt = { provider: "custom", model: DEFAULTS.stubModel };
      return {
        id,
        title: "Custom speech-to-text against a local stub that answers 401",
        secrets: [],
        needsStub: true,
        stt,
        cleanup: null,
        expectFailure: true,
        settings: {
          ...CLOUD_STT,
          cloudTranscriptionProvider: stt.provider,
          cloudTranscriptionBaseUrl: context.stubBaseUrl || "",
          cloudTranscriptionModel: stt.model,
          ...cleanupSettings(null),
        },
      };
    }
    default:
      throw new Error(`unknown route ${id}`);
  }
}

// Stable's choice first when it's downloaded, then the preference order.
function pickParakeetModel({ downloaded, stableChoice }) {
  const have = new Set(downloaded);
  if (stableChoice && have.has(stableChoice)) return stableChoice;
  return PARAKEET_PREFERENCE.find((id) => have.has(id)) || downloaded[0] || null;
}

function isProviderUnavailable(code) {
  return PROVIDER_UNAVAILABLE_CODES.has(code);
}

// The pill's `data-pill-state` while a dictation is under way: recording, then
// `thinking` while it's processed (`processing` is kept for older builds).
const BUSY_PILL_STATES = Object.freeze(["recording", "processing", "thinking"]);

function isPillBusy(state) {
  return BUSY_PILL_STATES.includes(state);
}

function isPillProcessing(state) {
  return state === "processing" || state === "thinking";
}

function failureCodeOf(step) {
  return step?.detail?.failure?.code || step?.errorCode || null;
}

function matches(step, expected) {
  return step && step.provider === expected.provider && step.model === expected.model;
}

function describeStep(step) {
  return step ? `${step.provider ?? "?"}/${step.model ?? "?"} (${step.outcome})` : "missing";
}

/**
 * Pass or fail for one dictation. `observed`:
 * - item: history-get-item's `item` (status, rawText, text, errorCode, hasAudio), or null
 *   with `timedOut` (no row in time) or `endedWithoutRow` (the pill went back to rest)
 * - steps: its steps ({ kind, outcome, provider, model, ms, errorCode, detail })
 * - totalMs: stop click to the saved row
 * - logProblems: unexpected warn/error entries during the route
 * - logNotes: known noise worth mentioning (a slow provider answer)
 * - errorCardText: the dictation window's error card, null when none showed
 * - stubHits: speech-to-text requests the stub server answered
 * - stall (stub-stall): { replacedAfterMs, firstDeadlineMs }: how long after the
 *   silent first send arrived its replacement did, and that send's deadline
 * Returns { pass, reason, sttMs, cleanupMs, totalMs, recall }.
 */
function evaluateDictation(plan, observed) {
  const { item, steps = [], totalMs = null, logProblems = [] } = observed;
  const stt = steps.find((s) => s.kind === "stt") || null;
  const cleanup = steps.find((s) => s.kind === "cleanup") || null;
  const result = {
    pass: false,
    reason: "",
    sttMs: stt?.ms ?? null,
    cleanupMs: cleanup?.ms ?? null,
    totalMs,
    recall: null,
  };
  const fail = (reason) => ({ ...result, reason });

  if (!item) {
    if (observed.timedOut) return fail("no History row within the time limit");
    if (observed.endedWithoutRow) {
      return fail("the dictation ended without a History row (cancelled, or nothing heard)");
    }
    return fail("no History row");
  }

  if (plan.expectFailure) {
    if (item.status !== "failed") return fail(`expected a failed row, got ${item.status}`);
    if (!item.hasAudio) return fail("the failed row did not keep its recording");
    if (!observed.stubHits) return fail("the stub server was never called");
    if (!observed.errorCardText) return fail("no dictation error card in the dictation window");
    const logged = logProblemsReason(logProblems);
    if (logged) return fail(logged);
    return { ...result, pass: true, reason: `failed as expected (${item.errorCode || "no code"})` };
  }

  if (item.status !== "completed") {
    const code = item.errorCode || "no code";
    return fail(
      isProviderUnavailable(item.errorCode)
        ? `provider unavailable: speech-to-text (${code})`
        : `row ${item.status} (${code})`
    );
  }
  if (!stt) return fail("no speech-to-text step recorded");
  if (stt.outcome !== "ok") {
    const code = failureCodeOf(stt);
    return fail(
      isProviderUnavailable(code)
        ? `provider unavailable: speech-to-text (${code})`
        : `speech-to-text step ${stt.outcome} (${code || "no code"})`
    );
  }
  if (!matches(stt, plan.stt)) {
    return fail(
      `speech-to-text ran ${describeStep(stt)}, expected ${plan.stt.provider}/${plan.stt.model}`
    );
  }

  result.recall = wordRecall(SENTENCE, item.rawText ?? stt.output ?? "");
  if (result.recall < MIN_WORD_RECALL) {
    return fail(
      `raw transcript has ${Math.round(result.recall * 100)}% of the words (needs ${MIN_WORD_RECALL * 100}%)`
    );
  }

  if (plan.cleanup) {
    if (!cleanup) return fail("no cleanup step recorded");
    if (cleanup.outcome !== "ok") {
      const code = failureCodeOf(cleanup);
      return fail(
        isProviderUnavailable(code)
          ? `provider unavailable: cleanup (${code})`
          : `cleanup step ${cleanup.outcome} (${code || "no code"})`
      );
    }
    if (!matches(cleanup, plan.cleanup)) {
      return fail(
        `cleanup ran ${describeStep(cleanup)}, expected ${plan.cleanup.provider}/${plan.cleanup.model}`
      );
    }
  } else if (cleanup && cleanup.outcome !== "skipped") {
    return fail(`cleanup ran (${describeStep(cleanup)}) though it is off for this route`);
  }

  if (plan.expectStubHits != null && observed.stubHits !== plan.expectStubHits) {
    return fail(
      `the stub answered ${observed.stubHits ?? 0} speech-to-text request(s), expected ${plan.expectStubHits}`
    );
  }

  const notes = [...(observed.logNotes || [])];
  if (plan.expectStallReplacement) {
    const stall = observed.stall;
    if (!Number.isFinite(stall?.replacedAfterMs) || !Number.isFinite(stall?.firstDeadlineMs)) {
      return fail("the stub never saw the replacement of its silent send");
    }
    const seconds = (value) => (value / 1000).toFixed(1);
    if (stall.replacedAfterMs >= stall.firstDeadlineMs) {
      return fail(
        `the replacement went out after ${seconds(stall.replacedAfterMs)} s, not before the first send's ${seconds(stall.firstDeadlineMs)} s deadline`
      );
    }
    notes.push(
      `replaced after ${seconds(stall.replacedAfterMs)} s, deadline ${seconds(stall.firstDeadlineMs)} s`
    );
  }

  const logged = logProblemsReason(logProblems);
  if (logged) return fail(logged);
  return { ...result, pass: true, reason: notes.length ? `ok (${notes.join("; ")})` : "ok" };
}

function logProblemsReason(problems) {
  if (!problems.length) return null;
  const first = problems[0].text.split(/\r?\n/)[0].slice(0, 160);
  return `${problems.length} warn/error log line(s): ${first}`;
}

const LOG_ENTRY = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] \[([A-Z]+)\]/;

// Log entries (a header line plus any continuation lines) from debugLogger's file format.
function parseLogEntries(text) {
  const entries = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = LOG_ENTRY.exec(line);
    if (match) entries.push({ at: match[1], level: match[2], text: line });
    else if (entries.length && line) entries[entries.length - 1].text += `\n${line}`;
  }
  return entries;
}

// The route's warn/error/fatal entries: `problems` that neither the noise list nor
// the route's own expectations explain, and `notes` for noise worth mentioning.
function scanLog(text, { routeId, noise = LOG_NOISE, expected = ROUTE_EXPECTED_LOG } = {}) {
  const problems = [];
  const notes = [];
  for (const entry of parseLogEntries(text)) {
    if (!["WARN", "ERROR", "FATAL"].includes(entry.level)) continue;
    if ((expected[routeId] || []).some((pattern) => pattern.test(entry.text))) continue;
    const known = noise.find(
      (n) => n.pattern.test(entry.text) && (!n.accept || n.accept(entry.text))
    );
    if (!known) problems.push(entry);
    else if (known.note) notes.push(known.note);
  }
  return { problems, notes: [...new Set(notes)] };
}

/**
 * The first "Transcription request stalled" entry's numbers, as the app logged
 * them: how long the stalled send ran before its replacement went out
 * (`replacedAfterMs`), its own deadline (`firstDeadlineMs`) and why it stalled.
 * Null without one.
 */
function stallFromLog(text) {
  const entry = parseLogEntries(text).find((item) =>
    /\] Transcription request stalled/.test(item.text)
  );
  if (!entry) return null;
  const number = (name) => {
    const match = new RegExp(`"${name}":\\s*(\\d+)`).exec(entry.text);
    return match ? Number(match[1]) : null;
  };
  const reason = /"reason":\s*"([a-z-]+)"/.exec(entry.text);
  return {
    replacedAfterMs: number("elapsedMs"),
    firstDeadlineMs: number("deadlineMs"),
    reason: reason ? reason[1] : null,
  };
}

// Replace every secret (and an endpoint's host) with a marker before anything is
// printed or written.
function redact(text, secrets = []) {
  let out = String(text ?? "");
  const values = new Set();
  for (const secret of secrets) {
    if (!secret) continue;
    values.add(secret);
    try {
      values.add(new URL(secret).host);
    } catch {
      // not a URL
    }
  }
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join("<redacted>");
  }
  return out;
}

// Names of snapshot items that differ (values are hashes or presence flags).
function changedSnapshotItems(before, after) {
  return Object.keys({ ...before, ...after }).filter((key) => before[key] !== after[key]);
}

// The user keeps working during a run, so a changed clipboard fails the run only
// when it now holds the dictated sentence; any other change is reported apart.
// Every other changed item fails.
function classifySafetyChanges(changed, { clipboardAfter = "" } = {}) {
  const failing = changed.filter((item) => item !== "clipboard");
  const others = [];
  if (changed.includes("clipboard")) {
    if (wordRecall(SENTENCE, clipboardAfter) >= 0.5) failing.push("clipboard");
    else others.push("clipboard");
  }
  return { failing, others };
}

function exitCodeFor({ setupFailed, results, safetyChanged }) {
  if (setupFailed) return 2;
  if (safetyChanged || results.some((r) => r.status === "fail")) return 1;
  return 0;
}

const ms = (value) => (value == null ? "-" : String(Math.round(value)));

function formatTable(results) {
  const rows = [
    ["route", "result", "stt ms", "cleanup ms", "total ms", "reason"],
    ...results.map((r) => [
      r.route,
      r.status,
      ms(r.sttMs),
      ms(r.cleanupMs),
      ms(r.totalMs),
      r.reason,
    ]),
  ];
  const widths = rows[0].map((_, col) =>
    col === rows[0].length - 1 ? 0 : Math.max(...rows.map((row) => String(row[col]).length))
  );
  return rows
    .map((row) =>
      row
        .map((cell, col) => (widths[col] ? String(cell).padEnd(widths[col]) : String(cell)))
        .join("  ")
    )
    .join("\n");
}

module.exports = {
  ROUTE_IDS,
  SENTENCE,
  FILLERS,
  MIN_WORD_RECALL,
  DEFAULTS,
  PARAKEET_PREFERENCE,
  LOG_NOISE,
  ROUTE_EXPECTED_LOG,
  STUB_RATE_LIMITED_PREFIX,
  STUB_STALL_PREFIX,
  stubBaseUrls,
  stubAnswer,
  parseArgs,
  selectRoutes,
  normalizeWords,
  wordRecall,
  pickDictationKey,
  envFileText,
  parseEnvFile,
  baseSettings,
  routePlan,
  pickParakeetModel,
  isProviderUnavailable,
  isPillBusy,
  isPillProcessing,
  evaluateDictation,
  parseLogEntries,
  scanLog,
  stallFromLog,
  redact,
  changedSnapshotItems,
  classifySafetyChanges,
  exitCodeFor,
  formatTable,
};
