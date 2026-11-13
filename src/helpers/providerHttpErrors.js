// ESM like emailCompose.js: imported by the renderer and loaded by the main
// process through require(esm). Pure on purpose (no electron, no logger) so
// both sides classify a provider failure the same way.

import { LLM_REQUEST_TIMEOUT_CODE } from "./llmRequestTimeout.js";
import { TRANSCRIPTION_REQUEST_TIMEOUT_CODE } from "./transcriptionRequestDeadline.js";
import {
  AZURE_SPEECH_DEFAULT_MODEL,
  AZURE_SPEECH_PROVIDER_ID,
} from "./azureSpeechTranscription.js";

// Azure Speech's endpoint is missing or isn't a Speech resource: the route's
// fail-closed error and a 404 share it (transcriptionRoute.ts names it too).
const AZURE_SPEECH_ENDPOINT_INVALID = "AZURE_SPEECH_ENDPOINT_INVALID";

export const PROVIDER_ERROR_CODES = Object.freeze({
  AUTH_FAILED: "PROVIDER_AUTH_FAILED",
  ACCESS_DENIED: "PROVIDER_ACCESS_DENIED",
  QUOTA_EXHAUSTED: "PROVIDER_QUOTA_EXHAUSTED",
  RATE_LIMITED: "PROVIDER_RATE_LIMITED",
  MODEL_NOT_FOUND: "PROVIDER_MODEL_NOT_FOUND",
  PAYLOAD_TOO_LARGE: "PROVIDER_PAYLOAD_TOO_LARGE",
  BAD_REQUEST: "PROVIDER_BAD_REQUEST",
  UNAVAILABLE: "PROVIDER_UNAVAILABLE",
  TIMEOUT: "PROVIDER_TIMEOUT",
  UNREACHABLE: "PROVIDER_UNREACHABLE",
  NO_RESPONSE: "PROVIDER_NO_RESPONSE",
  ERROR: "PROVIDER_ERROR",
  KEY_MISSING: "API_KEY_MISSING",
});

const C = PROVIDER_ERROR_CODES;

// "noteFormatting" opens the Note Formatting page and "noteRecording" the Live
// Recording page (resolveSettingsDestination in settings/settingsPages.ts).
const PROVIDER_SETTINGS_TARGETS = Object.freeze([
  "speechToText",
  "llms",
  "noteFormatting",
  "noteRecording",
]);

export const isProviderSettingsTarget = (value) => PROVIDER_SETTINGS_TARGETS.includes(value);

const SETTINGS_TARGET_BY_SURFACE = { transcription: "speechToText", llm: "llms" };

// Only failures the user fixes in Settings get the deep link.
const FIXABLE = new Set([
  C.AUTH_FAILED,
  C.ACCESS_DENIED,
  C.QUOTA_EXHAUSTED,
  C.MODEL_NOT_FOUND,
  C.NO_RESPONSE,
  C.KEY_MISSING,
  // Azure Speech's endpoint: missing (the route) or not a Speech resource (a 404).
  AZURE_SPEECH_ENDPOINT_INVALID,
]);

/**
 * The Settings section a stored error code is fixed in, for a surface
 * ("transcription" or "llm"), or undefined when Settings can't fix it: what a
 * failed History row offers, where only the code was kept.
 */
export function providerSettingsTargetFor(code, surface) {
  return FIXABLE.has(code) ? SETTINGS_TARGET_BY_SURFACE[surface] : undefined;
}

const MESSAGE_KEYS = {
  [C.AUTH_FAILED]: "providerErrors.authFailed",
  [C.ACCESS_DENIED]: "providerErrors.accessDenied",
  [C.QUOTA_EXHAUSTED]: "providerErrors.quotaExhausted",
  [C.RATE_LIMITED]: "providerErrors.rateLimited",
  [C.MODEL_NOT_FOUND]: "providerErrors.modelNotFound",
  [C.PAYLOAD_TOO_LARGE]: "providerErrors.payloadTooLarge",
  [C.BAD_REQUEST]: "providerErrors.badRequest",
  [C.UNAVAILABLE]: "providerErrors.unavailable",
  [C.TIMEOUT]: "providerErrors.timeout",
  [C.UNREACHABLE]: "providerErrors.unreachable",
  [C.NO_RESPONSE]: "providerErrors.noResponse",
  [C.ERROR]: "providerErrors.unknown",
};

// English twins of the en locale strings, by message key: Error.message is what
// History rows, logs and key-less surfaces show, so it reads as a sentence, not
// a status dump. The transcription-only hooks keys say "your transcription
// provider"; their twins name it, since History has no other place to. The
// rate-limit one isn't chosen here (a BYOK rate limit names its provider on
// every surface): the managed executor uses it, and stored failures name it.
const ENGLISH = {
  "providerErrors.authFailed": "{{provider}} rejected your API key.",
  "providerErrors.accessDenied": "{{provider}} denied access. Your key may not include this model.",
  "providerErrors.quotaExhausted": "Your {{provider}} account is out of credit.",
  "providerErrors.rateLimited":
    "{{provider}} rate-limited the request. Wait a moment and try again.",
  "providerErrors.modelNotFound": "{{provider}} doesn't recognize the model “{{model}}”.",
  "providerErrors.modelNotFoundNoModel": "{{provider}} doesn't recognize the selected model.",
  "providerErrors.payloadTooLarge": "This recording is too large for {{provider}}.",
  "providerErrors.requestTooLarge": "This request is too large for {{provider}}.",
  "providerErrors.badRequest": "{{provider}} couldn't process this request.",
  "providerErrors.unavailable": "{{provider}} is having problems right now. Try again shortly.",
  "providerErrors.timeout": "{{provider}} took too long to respond.",
  "providerErrors.unreachable": "Couldn't reach {{provider}}. Check your connection.",
  "providerErrors.noResponse":
    "Couldn't get a response from {{provider}}. Check your API key and connection.",
  "providerErrors.unknown": "{{provider}} returned an unexpected error.",
  "providerErrors.keyMissing":
    "No API key is set for {{provider}}. Add it in Settings → AI Connections & Local Models.",
  "providerErrors.selfHosted.authFailed": "Your server rejected the API key.",
  "providerErrors.selfHosted.accessDenied":
    "Your server denied access. The key may not include this model.",
  "providerErrors.selfHosted.quotaExhausted": "Your server says the account is out of credit.",
  "providerErrors.selfHosted.rateLimited":
    "Your server rate-limited the request. Wait a moment and try again.",
  "providerErrors.selfHosted.modelNotFound": "Your server doesn't recognize the model “{{model}}”.",
  "providerErrors.selfHosted.modelNotFoundNoModel":
    "Your server doesn't recognize the selected model.",
  "providerErrors.selfHosted.payloadTooLarge": "This recording is too large for your server.",
  "providerErrors.selfHosted.requestTooLarge": "This request is too large for your server.",
  "providerErrors.selfHosted.badRequest": "Your server couldn't process this request.",
  "providerErrors.selfHosted.unavailable":
    "Your server is having problems right now. Try again shortly.",
  "providerErrors.selfHosted.timeout": "Your server took too long to respond.",
  "providerErrors.selfHosted.unreachable": "Couldn't reach your server. Check that it's running.",
  "providerErrors.selfHosted.noResponse":
    "Couldn't get a response from your server. Check its API key and that it's running.",
  "providerErrors.selfHosted.unknown": "Your server returned an unexpected error.",
  "hooks.audioRecording.errorDescriptions.providerRateLimited":
    "{{provider}} rate-limited the request. Wait a moment and try again.",
  "hooks.audioRecording.errorDescriptions.providerKeyMissing":
    "No API key is set for {{provider}}.",
  "providerErrors.copilot.authFailed":
    "Your GitHub Copilot sign-in is no longer valid. Sign in again in Settings → AI Connections & Local Models.",
  "providerErrors.copilot.accessDenied":
    "GitHub Copilot refused this request. Your plan or your organization's policy may not allow this model.",
  "providerErrors.copilot.notSignedIn":
    "You're not signed in to GitHub Copilot. Sign in under Settings → AI Connections & Local Models.",
  "providerErrors.copilot.unsupportedRequest":
    "GitHub Copilot can only clean up dictation, format notes and translate. Choose another model for Chat and the Voice Assistant in Settings.",
  "providerErrors.azureSpeech.endpointNotFound":
    "Azure Speech couldn't find this endpoint. Check it in Settings → AI Connections & Local Models.",
  "providerErrors.azureSpeech.audioTooLong":
    "This recording is longer than Azure Speech accepts (under 2 hours).",
  "providerErrors.azureSpeech.modelUnavailable":
    "{{model}} isn't available on this Azure Speech resource. Use a Speech resource in a region that offers it.",
  "providerErrors.azureSpeech.languageUnsupported":
    "Azure Speech doesn't support the selected language. Choose another language, or Auto-detect.",
};

/** Every message key a classified provider error can carry (the keys of ENGLISH). */
export const PROVIDER_ERROR_MESSAGE_KEYS = Object.freeze(Object.keys(ENGLISH));

// Providers that sign in rather than take an API key word some failures their
// own way.
const PROVIDER_MESSAGE_KEYS = {
  copilot: {
    [C.AUTH_FAILED]: "providerErrors.copilot.authFailed",
    [C.ACCESS_DENIED]: "providerErrors.copilot.accessDenied",
    [C.KEY_MISSING]: "providerErrors.copilot.notSignedIn",
  },
};

export const SELF_HOSTED_NAME = "Your server";

const INVALID_KEY_SIGNAL =
  /invalid[ _-]?(x-)?api[ _-]?key|incorrect api key|api_key_invalid|authentication_error|unauthorized/i;
// Only signals that mean the account is out of credit. Rate-limit 429s use the
// broader words: Gemini's starts "You exceeded your current quota, please check
// your plan and billing details" and Groq's links to its /settings/billing page.
const QUOTA_SIGNAL =
  /insufficient_quota|credit balance|insufficient (credits|balance|funds)|out of credits|payment required/i;
const MODEL_SIGNAL =
  /model_not_found|model[^.\n]{0,80}(not found|does not exist|not available|is not supported)|(unknown|invalid|unsupported) model/i;
const MISSING_ITEM_SIGNAL = /\bitem with id\b[^.\n]{0,80}\bnot found\b/i;

const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

// Electron's net.fetch rejects with a plain Error whose message is the
// Chromium net error (no code). ERR_ABORTED is a cancellation, never a failure.
const ELECTRON_NET_ERROR = /net::ERR_[A-Z_]+/;
const ELECTRON_NET_TIMEOUTS = new Set(["net::ERR_TIMED_OUT", "net::ERR_CONNECTION_TIMED_OUT"]);

function electronNetError(err) {
  const match = typeof err.message === "string" ? err.message.match(ELECTRON_NET_ERROR) : null;
  return match && match[0] !== "net::ERR_ABORTED" ? match[0] : null;
}

const MAX_DETAIL_CHARS = 500;

const SECRET_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [redacted]"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_*.-]{4,}/g, "[redacted]"],
  [/\bgsk_[A-Za-z0-9*]{4,}/g, "[redacted]"],
  [/\bAIza[A-Za-z0-9_-]{4,}/g, "[redacted]"],
  [/\bxai-[A-Za-z0-9*]{4,}/g, "[redacted]"],
  [/\bgh[opusr]_[A-Za-z0-9_]{4,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{4,}/g, "[redacted]"],
];

function bodyToText(body) {
  if (body == null) return "";
  return typeof body === "string" ? body : JSON.stringify(body);
}

export function redactProviderBody(body) {
  let text = bodyToText(body);
  if (/<\s*(!doctype|html|body|head)\b/i.test(text)) return "<HTML response>";
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}

// What the provider itself said, for the card ("Azure Speech said: “…”") and
// Copy details: the innermost human sentence of its error body, never the
// body itself.
const MAX_PROVIDER_MESSAGE_CHARS = 300;
// Nested error bodies a message may embed (Azure's MAI wraps the backend's).
const MAX_EMBEDDED_DEPTH = 3;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The JSON a text is, or holds after a prefix ("MAI service returned an error:
// TooManyRequests - {…}"): an object, an array or a string; undefined when none.
function jsonIn(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return undefined;
  const whole = parseJson(trimmed);
  if ((whole && typeof whole === "object") || typeof whole === "string") return whole;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  const embedded = parseJson(trimmed.slice(start, end + 1));
  return embedded && typeof embedded === "object" ? embedded : undefined;
}

const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

// The human message of a parsed body: error.message (OpenAI, Azure, Gemini,
// Anthropic, Groq, OpenRouter), message, error as a string, detail (FastAPI),
// error_description (OAuth).
function messageOf(value) {
  if (nonEmptyString(value)) return value;
  if (Array.isArray(value)) return messageOf(value[0]);
  if (!value || typeof value !== "object") return "";
  const { error } = value;
  const candidates = [
    error && typeof error === "object" ? error.message : undefined,
    value.message,
    error,
    value.detail,
    value.error_description,
  ];
  return candidates.find(nonEmptyString) ?? "";
}

// A plain-text body is used only when it reads as a short sentence: no markup,
// some letters, not a dump.
function plainMessage(text) {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.startsWith("<") || /<\s*(!doctype|html|body|head)\b/i.test(trimmed)) {
    return "";
  }
  if (!/\p{L}/u.test(trimmed)) return "";
  return Array.from(trimmed).length <= MAX_PROVIDER_MESSAGE_CHARS ? trimmed : "";
}

function extractProviderMessage(text) {
  const parsed = jsonIn(text);
  if (parsed === undefined) return plainMessage(text);
  let message = messageOf(parsed);
  for (let depth = 0; message && depth < MAX_EMBEDDED_DEPTH; depth++) {
    const embedded = jsonIn(message);
    const inner = embedded === undefined || typeof embedded === "string" ? "" : messageOf(embedded);
    if (!inner) break;
    message = inner;
  }
  return message;
}

/**
 * Text a provider sent, made safe to show: invisible formatting characters
 * (bidi controls, zero-width marks) removed first, so they can't hide a key
 * from redaction or reorder what the card shows; control characters become
 * spaces; keys redacted; whitespace collapsed; at most 300 characters.
 */
export function sanitizeProviderMessage(value) {
  if (typeof value !== "string") return "";
  let text = value.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " ");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${chars.slice(0, MAX_PROVIDER_MESSAGE_CHARS).join("").trimEnd()}…`
    : text;
}

/** The provider's own message in an error body, sanitized; "" when it has none. */
export function providerMessageFrom(body) {
  return sanitizeProviderMessage(extractProviderMessage(bodyToText(body)));
}

function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) || undefined;
  const match = Object.keys(headers).find((key) => key.toLowerCase() === name);
  return match ? headers[match] : undefined;
}

function requestIdFrom(headers) {
  return (
    readHeader(headers, "x-request-id") ||
    readHeader(headers, "request-id") ||
    readHeader(headers, "apim-request-id") ||
    readHeader(headers, "cf-ray")
  );
}

function codeForStatus(status, text, selfHosted) {
  if (status === 401) return C.AUTH_FAILED;
  if ((status === 400 || status === 403) && INVALID_KEY_SIGNAL.test(text)) return C.AUTH_FAILED;
  if (status === 402) return C.QUOTA_EXHAUSTED;
  if ([400, 403, 429].includes(status) && QUOTA_SIGNAL.test(text)) return C.QUOTA_EXHAUSTED;
  if (status === 403) return C.ACCESS_DENIED;
  if (status === 429) return C.RATE_LIMITED;
  if (status === 404) {
    // OpenAI 404s an input item it no longer holds; the model itself is fine.
    if (MISSING_ITEM_SIGNAL.test(text)) return C.BAD_REQUEST;
    // A self-hosted 404 is far more often a wrong URL than a wrong model.
    return selfHosted && !MODEL_SIGNAL.test(text) ? C.ERROR : C.MODEL_NOT_FOUND;
  }
  if (status === 400 && MODEL_SIGNAL.test(text)) return C.MODEL_NOT_FOUND;
  if (status === 413) return C.PAYLOAD_TOO_LARGE;
  if ([400, 415, 422].includes(status)) return C.BAD_REQUEST;
  if (status === 408 || status === 504) return C.TIMEOUT;
  if (status >= 500 && status < 600) return C.UNAVAILABLE;
  return C.ERROR;
}

// Azure Speech answers `{"error":{"code","message","innerError":{"code"}}}`.
// Its 404 is a wrong endpoint (not a Speech resource), never a model, and its
// 400s name the reason in innerError.code. Those get their own sentences;
// 401/403, 429 and 5xx classify as for any provider.
const AZURE_SPEECH_MODEL_CODES = new Set([
  "InvalidModel",
  "InvalidBaseModel",
  "ModelDeprecated",
  "ModelNotDeployable",
]);
const AZURE_SPEECH_LOCALE_CODES = new Set(["InvalidLocale", "UnsupportedLanguageCode"]);

function azureSpeechErrorShape(text) {
  try {
    const error = JSON.parse(text)?.error;
    if (!error || typeof error !== "object") return { inner: "", message: "" };
    return {
      inner: typeof error.innerError?.code === "string" ? error.innerError.code : "",
      message: typeof error.message === "string" ? error.message : "",
    };
  } catch {
    return { inner: "", message: "" };
  }
}

function azureSpeechClassification(status, text) {
  if (status === 404) {
    return {
      code: AZURE_SPEECH_ENDPOINT_INVALID,
      messageKey: "providerErrors.azureSpeech.endpointNotFound",
    };
  }
  if (status !== 400 && status !== 422) return null;
  const { inner, message } = azureSpeechErrorShape(text);
  if (inner === "AudioLengthLimitExceeded") {
    return { code: C.PAYLOAD_TOO_LARGE, messageKey: "providerErrors.azureSpeech.audioTooLong" };
  }
  // Regions without MAI answer "Enhanced mode with model is currently not supported yet".
  if (AZURE_SPEECH_MODEL_CODES.has(inner) || /enhanced mode/i.test(message)) {
    return { code: C.MODEL_NOT_FOUND, messageKey: "providerErrors.azureSpeech.modelUnavailable" };
  }
  if (AZURE_SPEECH_LOCALE_CODES.has(inner) || /\blocale/i.test(message)) {
    // The language is a Recognition setting, so this one points there too.
    return {
      code: C.BAD_REQUEST,
      messageKey: "providerErrors.azureSpeech.languageUnsupported",
      settingsTarget: true,
    };
  }
  return null;
}

function buildClassification(
  code,
  { provider, providerId, model, surface, selfHosted, technicalDetails }
) {
  const providerName = selfHosted ? SELF_HOSTED_NAME : provider;
  const messageParams = { provider: providerName };
  let messageKey = MESSAGE_KEYS[code];
  if (code === C.MODEL_NOT_FOUND) {
    if (model) messageParams.model = model;
    else messageKey = "providerErrors.modelNotFoundNoModel";
  }
  if (code === C.KEY_MISSING) {
    messageKey =
      surface === "transcription"
        ? "hooks.audioRecording.errorDescriptions.providerKeyMissing"
        : "providerErrors.keyMissing";
  }
  // LLM surfaces send text, not a recording.
  if (surface === "llm" && code === C.PAYLOAD_TOO_LARGE) {
    messageKey = "providerErrors.requestTooLarge";
  }
  // "Your server" takes a different case or article in each sentence in many
  // languages (Russian, German), so self-hosted errors have their own sentences.
  if (selfHosted && messageKey.startsWith("providerErrors.")) {
    messageKey = messageKey.replace("providerErrors.", "providerErrors.selfHosted.");
  }
  const providerKey = PROVIDER_MESSAGE_KEYS[providerId]?.[code];
  if (providerKey) messageKey = providerKey;
  const settingsTarget = providerSettingsTargetFor(code, surface);
  return {
    code,
    messageKey,
    messageParams,
    surface,
    ...(settingsTarget ? { settingsTarget } : {}),
    technicalDetails: { provider: providerName, ...(technicalDetails || {}) },
  };
}

function englishMessage({ messageKey, messageParams }) {
  return ENGLISH[messageKey].replace(/\{\{(\w+)\}\}/g, (_, name) => messageParams[name] ?? "");
}

function toError(classification, extra = {}) {
  return Object.assign(new Error(englishMessage(classification)), classification, extra);
}

/**
 * Classifies a provider's HTTP failure. Besides the answer (`status`, `body`,
 * `headers`), the request may say how many times it was sent (`attempts`) and
 * how long the provider asked to wait (`retryAfterMs`); both, and the
 * provider's own message (`providerMessage`, sanitized), ride on the error and
 * in its technical details. `quoteBody: false` keeps a body that isn't the
 * provider's own words (an SDK's message) out of `providerMessage`.
 */
export function providerHttpError(args) {
  const {
    provider,
    providerId,
    status,
    body,
    headers,
    model,
    surface,
    selfHosted = false,
    attempts,
    retryAfterMs,
    quoteBody = true,
  } = args;
  const text = bodyToText(body);
  const underlyingError = redactProviderBody(text);
  const requestId = requestIdFrom(headers);
  const providerMessage = quoteBody ? providerMessageFrom(text) : "";
  const request = {
    ...(providerMessage ? { providerMessage } : {}),
    ...(Number.isInteger(attempts) && attempts > 1 ? { attempts } : {}),
    ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? { retryAfterMs: Math.round(retryAfterMs) }
      : {}),
  };
  const technicalDetails = {
    status,
    ...(requestId ? { requestId } : {}),
    ...(underlyingError ? { underlyingError } : {}),
    ...request,
  };
  const azure =
    providerId === AZURE_SPEECH_PROVIDER_ID ? azureSpeechClassification(status, text) : null;
  if (azure) {
    const ctx = {
      provider,
      providerId,
      model: model || AZURE_SPEECH_DEFAULT_MODEL,
      surface,
      selfHosted: false,
      technicalDetails,
    };
    const classification = buildClassification(azure.code, ctx);
    classification.messageKey = azure.messageKey;
    if (azure.code === C.MODEL_NOT_FOUND) classification.messageParams.model = ctx.model;
    const target = SETTINGS_TARGET_BY_SURFACE[surface];
    if (azure.settingsTarget && target) classification.settingsTarget = target;
    return toError(classification, { status, ...request });
  }
  return toError(
    buildClassification(codeForStatus(status, text, selfHosted), {
      provider,
      providerId,
      model,
      surface,
      selfHosted,
      technicalDetails,
    }),
    { status, ...request }
  );
}

export function providerError(code, ctx) {
  return toError(buildClassification(code, ctx), { provider: ctx.provider });
}

// A request GitHub Copilot can't serve (chat, the voice assistant, an image),
// refused before anything is sent. `reason` is copilotRequestRefusal's, kept
// for Copy details.
export function copilotUnsupportedRequestError(reason) {
  const ctx = {
    provider: "GitHub Copilot",
    providerId: "copilot",
    surface: "llm",
    ...(reason ? { technicalDetails: { underlyingError: reason } } : {}),
  };
  return toError(
    {
      ...buildClassification(C.BAD_REQUEST, ctx),
      messageKey: "providerErrors.copilot.unsupportedRequest",
      settingsTarget: SETTINGS_TARGET_BY_SURFACE.llm,
    },
    { provider: ctx.provider, ...(reason ? { reason } : {}) }
  );
}

export function asProviderError(err, ctx) {
  if (!err || typeof err !== "object" || err.messageKey || err.name === "AbortError") return err;
  const inner = err.name === "AI_RetryError" && err.lastError ? err.lastError : err;
  const netError = electronNetError(inner);
  const nodeCode = [inner.code, inner.cause?.code].find((code) => NETWORK_CODES.has(code));
  let classified = null;
  if (typeof inner.statusCode === "number") {
    classified = providerHttpError({
      ...ctx,
      status: inner.statusCode,
      body: inner.responseBody ?? inner.message,
      headers: inner.responseHeaders,
      // Only a body the provider sent is quoted, never an SDK's own message.
      quoteBody: inner.responseBody != null,
    });
  } else if (inner.code === TRANSCRIPTION_REQUEST_TIMEOUT_CODE) {
    classified = providerError(C.TIMEOUT, {
      ...ctx,
      technicalDetails: { underlyingError: TRANSCRIPTION_REQUEST_TIMEOUT_CODE },
    });
  } else if (inner.code === LLM_REQUEST_TIMEOUT_CODE || inner.name === "TimeoutError") {
    classified = providerError(C.TIMEOUT, ctx);
  } else if (netError) {
    classified = providerError(ELECTRON_NET_TIMEOUTS.has(netError) ? C.TIMEOUT : C.UNREACHABLE, {
      ...ctx,
      technicalDetails: { underlyingError: netError },
    });
  } else if (
    nodeCode ||
    (inner instanceof TypeError && /fetch failed|network/i.test(inner.message))
  ) {
    classified = providerError(C.UNREACHABLE, {
      ...ctx,
      ...(nodeCode ? { technicalDetails: { underlyingError: nodeCode } } : {}),
    });
  } else if (inner instanceof TypeError && /failed to fetch/i.test(inner.message)) {
    // Chromium's fetch also reports a CORS-blocked HTTP error this way (OpenAI
    // answers a bad sk- key with a 401 that has no CORS header), so online it
    // may be the key. Main never sees this message.
    classified = providerError(
      globalThis.navigator?.onLine === false ? C.UNREACHABLE : C.NO_RESPONSE,
      ctx
    );
  }
  if (!classified) return err;
  classified.cause = err;
  return classified;
}
