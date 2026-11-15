// Insights › AI usage: what one request to an AI provider looked like, as
// numbers and ids. Pure ESM, shared by main (require(esm): usageLedger.js,
// usageLedgerStore.js, the batch transcription request, Copilot's runtime) and
// the renderer (utils/usageLedger.ts).
//
// Nothing here ever holds text, a prompt, a body, a URL, a header or an error
// message: models are sanitized ids (a URL-shaped one is dropped), codes are
// identifiers, connections are stage A's descriptor ids (hashes for a
// feature's own endpoint).
//
// Token counts are the provider's own, as reported, per request; whether a
// subtotal is inside its total depends on the provider:
// - OpenAI Chat Completions (and OpenAI-compatible servers: Groq, OpenRouter,
//   custom, self-hosted, Corti): prompt_tokens includes cached reads
//   (prompt_tokens_details.cached_tokens), completion_tokens includes
//   reasoning (completion_tokens_details.reasoning_tokens); no cache writes.
// - OpenAI Responses: input_tokens includes cached reads, output_tokens
//   includes reasoning.
// - Gemini (generateContent): promptTokenCount includes cached content;
//   thoughtsTokenCount is NOT inside candidatesTokenCount.
// - Anthropic Messages: input_tokens excludes cache reads and cache writes
//   (cache_read_input_tokens, cache_creation_input_tokens are separate);
//   output_tokens includes thinking.
// - AI SDK (chat and the assistant): input includes cache reads and writes,
//   output includes reasoning (the SDK normalizes every provider to that).
// - GitHub Copilot (assistant.usage): stored as the runtime reports them; the
//   SDK doesn't say whether inputTokens includes cacheReadTokens.

import { isCancellation } from "./connectionOutcomeTargets.js";

/** Bumped when what a row means changes; stored on every row. 2: per-send timings, `STALLED`. */
export const USAGE_COLLECTOR_VERSION = 2;

/** The features a request is counted under. */
export const USAGE_FEATURES = Object.freeze([
  "recognition",
  "retranscribe",
  "fileTranscription",
  "cleanup",
  "styles",
  "translation",
  "selectionEdit",
  "assistant",
  "chat",
  "noteFormatting",
  "promptStudio",
  "promptTest",
  "other",
]);

/** Speech-to-text features: their rows carry audio. */
export const USAGE_SPEECH_FEATURES = Object.freeze([
  "recognition",
  "retranscribe",
  "fileTranscription",
]);

/** @param {unknown} feature */
export const isUsageFeature = (feature) =>
  typeof feature === "string" && USAGE_FEATURES.includes(feature);

/**
 * How a send ended on the wire. `unknown` is a row written at dispatch whose
 * finish never came (the app quit or crashed); `cancelled` was stopped after
 * it was sent, so the provider may still bill it.
 */
export const USAGE_TRANSPORTS = Object.freeze([
  "answered",
  "failed",
  "timeout",
  "cancelled",
  "unknown",
]);

/** What our own checks made of an answered reply. */
export const USAGE_APP_OUTCOMES = Object.freeze(["accepted", "rejected"]);

/**
 * A send the stall watch aborted and replaced (its transport `timeout`): its
 * upload stopped moving, or its body went out and no answer came. Billing
 * unknown.
 */
export const USAGE_STALLED_CODE = "STALLED";

/**
 * A failed send's codes for the network rather than the provider's answer:
 * with a `timeout` send, they make its whole operation stalled, left out of
 * response times (usageLedgerStore.js).
 */
export const USAGE_NETWORK_CODES = Object.freeze(["PROVIDER_UNREACHABLE", "PROVIDER_NO_RESPONSE"]);

/** The billing routes a row names; anything else is `other`. */
export const USAGE_PROVIDERS = Object.freeze([
  "openai",
  "anthropic",
  "gemini",
  "groq",
  "openrouter",
  "mistral",
  "xai",
  "deepgram",
  "assemblyai",
  "azure-speech",
  "tinfoil",
  "corti",
  "custom",
  "self-hosted",
  "openwhispr",
  "copilot",
  "other",
]);

const PROVIDER_ALIASES = Object.freeze({
  lan: "self-hosted",
  cloud: "openwhispr",
  "openwhispr-cloud": "openwhispr",
});

// On-device engines: they cost nothing, and no request leaves the computer.
const LOCAL_PROVIDERS = new Set([
  "local",
  "local-whisper",
  "local-parakeet",
  "whisper",
  "parakeet",
  "cohere",
  "llama",
  "local-fallback",
]);

/** Whether a provider id is an on-device engine (never counted). */
export function isLocalUsageProvider(raw) {
  return typeof raw === "string" && LOCAL_PROVIDERS.has(raw.trim().toLowerCase());
}

/** A provider id as a row names it: a known billing route, or `other`. */
export function normalizeUsageProvider(raw) {
  if (typeof raw !== "string") return "other";
  const id = raw.trim().toLowerCase();
  if (PROVIDER_ALIASES[id]) return PROVIDER_ALIASES[id];
  return USAGE_PROVIDERS.includes(id) ? id : "other";
}

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,119}$/;
const URL_SHAPED = [
  /:\/\//,
  /^www\./i,
  /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i,
  // A host name followed by a path: `api.example.com/v1`.
  /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?\//i,
  // A bare host name on a common top-level domain.
  /^([a-z0-9-]+\.)+(com|net|org|io|ai|dev|app|cloud|co|us|eu)(:\d+)?$/i,
];

/**
 * The model id a row keeps: a short id of letters, digits and `._:@/+-`, or
 * null. A URL-shaped value (a custom endpoint typed into the model field) is
 * dropped, never stored; the row itself is kept.
 */
export function sanitizeUsageModel(raw) {
  if (typeof raw !== "string") return null;
  const model = raw.trim();
  if (!MODEL_PATTERN.test(model)) return null;
  if (URL_SHAPED.some((pattern) => pattern.test(model))) return null;
  return model;
}

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A code as a row keeps it: an UPPER_SNAKE identifier, or null. */
export function sanitizeUsageCode(raw) {
  return typeof raw === "string" && CODE_PATTERN.test(raw) ? raw : null;
}

const CONNECTION_PATTERN = /^[A-Za-z0-9:._@-]{1,160}$/;

/**
 * A connection reference as a row keeps it: stage A's descriptor id
 * (`provider:openai`, `cloud`, `copilot`, `endpoint:<hash>`, …), never a URL.
 */
export function sanitizeConnectionRef(raw) {
  if (typeof raw !== "string") return null;
  const ref = raw.trim();
  if (!CONNECTION_PATTERN.test(ref) || ref.includes("//")) return null;
  return ref;
}

/** The connection a request without a stage A descriptor is counted under. */
export function fallbackConnectionRef(provider) {
  const normalized = normalizeUsageProvider(provider);
  if (normalized === "openwhispr") return "cloud";
  if (normalized === "copilot") return "copilot";
  return `provider:${normalized}`;
}

const TIMEOUT_CODES = new Set([
  "PROVIDER_TIMEOUT",
  "LLM_REQUEST_TIMEOUT",
  "TRANSCRIPTION_REQUEST_TIMEOUT",
  "COPILOT_TIMEOUT",
]);

/** How a send that threw ended: `cancelled`, `timeout` or `failed`. */
export function usageTransportOfError(error) {
  if (isCancellation(error)) return "cancelled";
  const failure = /** @type {{ code?: unknown, name?: unknown }} */ (error || {});
  if (typeof failure.code === "string" && TIMEOUT_CODES.has(failure.code)) return "timeout";
  if (failure.name === "TimeoutError") return "timeout";
  return "failed";
}

/** A failure's code as a row keeps it (never its message). */
export function usageCodeOfError(error) {
  const failure = /** @type {{ code?: unknown }} */ (error || {});
  return sanitizeUsageCode(failure.code);
}

/**
 * An HTTP status's code when nothing classified the reply yet (the body is
 * read later, or never): the providers' families, without reading a body.
 */
export function usageCodeOfStatus(status) {
  if (!Number.isInteger(status) || status < 400) return null;
  if (status === 401) return "PROVIDER_AUTH_FAILED";
  if (status === 403) return "PROVIDER_ACCESS_DENIED";
  if (status === 404) return "PROVIDER_MODEL_NOT_FOUND";
  if (status === 408 || status === 504) return "PROVIDER_TIMEOUT";
  if (status === 413) return "PROVIDER_PAYLOAD_TOO_LARGE";
  if (status === 429) return "PROVIDER_RATE_LIMITED";
  if (status >= 500) return "PROVIDER_UNAVAILABLE";
  return "PROVIDER_BAD_REQUEST";
}

// ── Tokens ───────────────────────────────────────────────────────────────────

/** A provider's count as a row keeps it: a non-negative integer, or null. */
export function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.round(value), Number.MAX_SAFE_INTEGER)
    : null;
}

function tokens(input, output, cacheRead, cacheWrite, reasoning) {
  const result = {
    input: tokenCount(input),
    output: tokenCount(output),
    cacheRead: tokenCount(cacheRead),
    cacheWrite: tokenCount(cacheWrite),
    reasoning: tokenCount(reasoning),
  };
  return Object.values(result).some((value) => value !== null) ? result : null;
}

/** OpenAI Chat Completions or Responses `usage` (and OpenAI-compatible servers). */
export function tokensFromOpenAiUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  if ("input_tokens" in usage || "output_tokens" in usage) {
    return tokens(
      usage.input_tokens,
      usage.output_tokens,
      usage.input_tokens_details?.cached_tokens,
      null,
      usage.output_tokens_details?.reasoning_tokens
    );
  }
  return tokens(
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    null,
    usage.completion_tokens_details?.reasoning_tokens
  );
}

/** Gemini's `usageMetadata`. */
export function tokensFromGeminiUsage(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  return tokens(
    metadata.promptTokenCount,
    metadata.candidatesTokenCount,
    metadata.cachedContentTokenCount,
    null,
    metadata.thoughtsTokenCount
  );
}

/** Anthropic Messages' `usage`. */
export function tokensFromAnthropicUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return tokens(
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens,
    null
  );
}

/** GitHub Copilot's `assistant.usage` (as copilotRuntime keeps it, or the event's data). */
export function tokensFromCopilotUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return tokens(
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.reasoningTokens
  );
}

/**
 * The AI SDK's usage, from a model call's `finish` part: the provider-level
 * shape (`inputTokens: { total, cacheRead, cacheWrite }`, `outputTokens:
 * { total, reasoning }`), or an older flat one (numbers).
 */
export function tokensFromAiSdkUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (input && typeof input === "object") {
    return tokens(
      input.total,
      output && typeof output === "object" ? output.total : output,
      input.cacheRead,
      input.cacheWrite,
      output && typeof output === "object" ? output.reasoning : usage.reasoningTokens
    );
  }
  return tokens(
    input,
    output,
    usage.cachedInputTokens ?? usage.inputTokenDetails?.cacheReadTokens,
    usage.inputTokenDetails?.cacheWriteTokens,
    usage.reasoningTokens ?? usage.outputTokenDetails?.reasoningTokens
  );
}

/**
 * OpenWhispr Cloud's answers say nothing about tokens today; when one carries
 * a `usage` object with OpenAI-style or camelCase counts, they are kept.
 */
export function tokensFromCloudUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return tokensFromCopilotUsage(usage) ?? tokensFromOpenAiUsage(usage);
}

// ── Coverage ─────────────────────────────────────────────────────────────────

/** What this stage doesn't count, named on the page (insights.aiUsage.notCounted.*). */
export const USAGE_NOT_COVERED = Object.freeze([
  "proxiedSpeech",
  "streamingSpeech",
  "meetings",
  "localModels",
  "enterprise",
]);
