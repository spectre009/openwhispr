import {
  featureForScope,
  isCancellation,
  llmOutcomeTarget,
} from "../helpers/connectionOutcomeTargets.js";
import { asProviderError } from "../helpers/providerHttpErrors.js";
import {
  isLocalUsageProvider,
  tokensFromAiSdkUsage,
  usageCodeOfError,
  usageCodeOfStatus,
  usageTransportOfError,
} from "../helpers/usageLedgerShared.js";
import type { InferenceScope } from "../config/inferenceScopes";
import type {
  UsageAttemptBegin,
  UsageAttemptFinish,
  UsageCorrelation,
  UsageFeature,
  UsageRef,
  UsageTokens,
} from "../types/electron";

/**
 * Insights › AI usage, the renderer's producers: one row per send this
 * renderer makes itself (processText's providers that call fetch here, the
 * AI SDK's model calls in chat and the assistant), reported to main's
 * collector (helpers/usageLedger.js), which stamps the account at begin.
 * A request main sends on the renderer's behalf (Anthropic, Copilot,
 * OpenWhispr Cloud) is recorded there; the renderer passes its operation's
 * `ref()` along and settles what its own checks made of the reply. Fire and
 * forget: nothing here waits on main, and nothing throws into a request.
 * Numbers and ids only.
 */

const ENTERPRISE_PROVIDERS = new Set(["bedrock", "azure", "vertex"]);

/** The feature a language-model request counts under. */
export function usageFeatureFor(
  scope: string | undefined,
  options: { explicit?: UsageFeature; connectionFeature?: string } = {}
): UsageFeature {
  if (options.explicit) return options.explicit;
  if (options.connectionFeature === "styles") return "styles";
  const feature = featureForScope(scope);
  switch (feature) {
    case "cleanup":
    case "assistant":
    case "translation":
    case "chat":
    case "noteFormatting":
      return feature;
    default:
      return "other";
  }
}

export interface UsageTargetRequest {
  /** The resolved provider id (`openai`, `custom`, `lan`, `openwhispr`, …). */
  provider: string | undefined;
  /** A custom endpoint's URL, as its feature's setting holds it (never stored). */
  baseUrl?: string;
  /** A self-hosted server's URL (never stored). */
  lanUrl?: string;
  /** Whose custom key slot the request reads. */
  scope?: InferenceScope | string;
}

export interface UsageAttempt {
  /** The response arrived with this status (2xx: answered). */
  response(status: number): void;
  /** What the reply says it used (provider-reported) and the model that answered. */
  tokens(tokens: UsageTokens | null, model?: string | null): void;
  /** Answered, and closed now. */
  answered(info?: { tokens?: UsageTokens | null; model?: string | null }): void;
  /** The send threw (a network failure, our deadline, a cancel): closed now. */
  fail(error: unknown, status?: number | null): void;
}

export interface UsageOperation {
  readonly operationId: string;
  readonly feature: UsageFeature;
  /** Plain data for a request main sends: the operation, never a function. */
  ref(attempt?: number): UsageRef;
  /** A send is about to go out from this renderer. */
  begin(meta?: { model?: string | null }): UsageAttempt;
  /** The open send's reply says what it used (provider-reported) and which model answered. */
  tokens(tokens: UsageTokens | null, model?: string | null): void;
  /** The open send's answer is complete (a stream that ran to its end). */
  answered(info?: { tokens?: UsageTokens | null; model?: string | null }): void;
  /**
   * The operation is over: closes an open send (a cancel as cancelled after
   * send), then records what our own checks made of the reply (accepted, or
   * rejected with the error's code). A cancel or a failed send settles
   * nothing; `settle: false` (chat) neither.
   */
  end(result?: { error?: unknown; settle?: boolean }): void;
}

type Api = NonNullable<Window["electronAPI"]>;

function api(): Api | undefined {
  return typeof window !== "undefined" ? window.electronAPI : undefined;
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

async function customSlot(scope: string | undefined): Promise<string | null> {
  if (!scope) return null;
  // Loaded only for a custom endpoint: the resolvers stage A reads its slots with.
  const [{ llmCustomEndpoint }, { getSettings }] = await Promise.all([
    import("../components/settings/connectionUsage"),
    import("../stores/settingsStore"),
  ]);
  return llmCustomEndpoint(scope as InferenceScope, getSettings())?.slot ?? null;
}

async function resolveTarget(
  request: UsageTargetRequest
): Promise<{ connectionRef: string | null; slot: string | null }> {
  try {
    const slot = request.provider === "custom" ? await customSlot(request.scope) : null;
    const target = llmOutcomeTarget({
      provider: request.provider,
      baseUrl: request.baseUrl,
      lanUrl: request.lanUrl,
      slot,
    });
    return { connectionRef: target?.id ?? null, slot: target?.slot ?? null };
  } catch {
    return { connectionRef: null, slot: null };
  }
}

/** Whether a provider's requests are counted at all (local models and enterprise aren't). */
export function isUsageCounted(provider: string | undefined): boolean {
  if (!provider) return false;
  return !isLocalUsageProvider(provider) && !ENTERPRISE_PROVIDERS.has(provider);
}

interface OpenAttempt {
  attemptId: string;
  status: number | null;
  tokens: UsageTokens | null;
  model: string | null;
}

/**
 * One logical request (a cleanup, a chat turn) and every send it makes.
 * Null when nothing is counted for its provider (a local model, an
 * enterprise deployment) or there's no bridge to main.
 */
export function createUsageOperation({
  feature,
  target,
  correlation,
  operationId = newId(),
}: {
  feature: UsageFeature;
  target: UsageTargetRequest;
  correlation?: UsageCorrelation;
  operationId?: string;
}): UsageOperation | null {
  try {
    const bridge = api();
    if (!isUsageCounted(target.provider) || !bridge?.usageAttemptBegin) return null;
    const provider = target.provider === "lan" ? "self-hosted" : (target.provider as string);
    const resolved = resolveTarget(target);
    // Main hears begin, finish and settle in the order they happened.
    let queue: Promise<unknown> = Promise.resolve();
    const send = (fn: () => void) => {
      queue = queue.then(fn).catch(() => {});
    };
    let ordinal = 0;
    let open: OpenAttempt | null = null;
    let current: UsageAttempt | null = null;
    let lastClosed: "answered" | "other" | null = null;
    let ended = false;

    const finish = (attempt: OpenAttempt, patch: UsageAttemptFinish) => {
      send(() => bridge.usageAttemptFinish?.(attempt.attemptId, patch));
    };
    // Closes the open send with what it knows: its status, or a failure.
    const closeOpen = () => {
      const attempt = open;
      if (!attempt) return;
      open = null;
      const status = attempt.status;
      const answered = status !== null && status >= 200 && status < 300;
      lastClosed = answered ? "answered" : "other";
      finish(attempt, {
        transport: answered ? "answered" : "failed",
        httpStatus: status,
        code: answered ? null : usageCodeOfStatus(status),
        tokens: attempt.tokens,
        model: attempt.model,
      });
    };

    const operation: UsageOperation = {
      operationId,
      feature,
      ref: (attempt?: number) => ({
        operationId,
        feature,
        ...(correlation ? { correlation } : {}),
        ...(Number.isInteger(attempt) ? { attempt } : {}),
      }),
      begin(meta = {}) {
        try {
          closeOpen();
          ordinal += 1;
          const attempt: OpenAttempt = {
            attemptId: newId(),
            status: null,
            tokens: null,
            model: meta.model ?? null,
          };
          open = attempt;
          const startedAtMs = Date.now();
          const number = ordinal;
          send(async () => {
            const { connectionRef, slot } = await resolved;
            const input: UsageAttemptBegin = {
              attemptId: attempt.attemptId,
              operationId,
              attempt: number,
              feature,
              provider,
              connectionRef,
              slot,
              model: meta.model ?? null,
              startedAtMs,
              ...(correlation ? { correlation } : {}),
            };
            bridge.usageAttemptBegin?.(input);
          });
          const isOpen = () => open === attempt;
          const handle: UsageAttempt = {
            response(status) {
              if (isOpen() && Number.isInteger(status)) attempt.status = status;
            },
            tokens(tokens, model) {
              if (!isOpen()) return;
              if (tokens) attempt.tokens = tokens;
              if (model) attempt.model = model;
            },
            answered(info = {}) {
              if (!isOpen()) return;
              if (info.tokens) attempt.tokens = info.tokens;
              if (info.model) attempt.model = info.model;
              if (attempt.status === null) attempt.status = 200;
              closeOpen();
            },
            fail(error, status = null) {
              if (!isOpen()) return;
              if (Number.isInteger(status)) attempt.status = status;
              open = null;
              lastClosed = "other";
              finish(attempt, failurePatch(attempt, error));
            },
          };
          current = handle;
          return handle;
        } catch {
          return INERT_ATTEMPT;
        }
      },
      tokens(tokens, model) {
        if (open) current?.tokens(tokens, model);
      },
      answered(info) {
        if (open) current?.answered(info);
      },
      end({ error, settle = true } = {}) {
        if (ended) return;
        ended = true;
        try {
          const failed = error !== undefined && error !== null;
          const cancelled = failed && isCancellation(error);
          const attempt = open;
          if (attempt) {
            open = null;
            const answered =
              attempt.status !== null && attempt.status >= 200 && attempt.status < 300;
            // A complete reply: accepted, or refused by our own checks
            // (non-streaming requests only; a stream's error is its own).
            if (answered && (!failed || (settle && !cancelled))) {
              lastClosed = "answered";
              finish(attempt, {
                transport: "answered",
                httpStatus: attempt.status,
                tokens: attempt.tokens,
                model: attempt.model,
                ...(settle
                  ? failed
                    ? { appOutcome: "rejected", code: usageCodeOfError(error) }
                    : { appOutcome: "accepted" }
                  : {}),
              });
              return;
            }
            // Stopped while in flight (billing unknown), or the send failed.
            lastClosed = "other";
            finish(attempt, failurePatch(attempt, error));
            return;
          }
          if (!settle || cancelled) return;
          // The reply was checked after its send closed, or main sent it.
          if (lastClosed === "other") return;
          send(() =>
            bridge.usageOperationSettle?.(
              operationId,
              failed
                ? { appOutcome: "rejected", code: usageCodeOfError(error) }
                : { appOutcome: "accepted" }
            )
          );
        } catch {
          // The reply matters more than its record.
        }
      },
    };
    return operation;
  } catch {
    return null;
  }
}

// A send that ended without an answer we accept: cancelled after it went out
// (the provider may still bill it), timed out or failed, with the classified
// code (or the status's).
function failurePatch(attempt: OpenAttempt, error: unknown): UsageAttemptFinish {
  const status = attempt.status;
  const hasError = error !== undefined && error !== null;
  let transport: UsageAttemptFinish["transport"];
  if (hasError && isCancellation(error)) transport = "cancelled";
  else if (status !== null && status >= 400) transport = "failed";
  else if (hasError) transport = usageTransportOfError(error) as UsageAttemptFinish["transport"];
  else transport = status !== null && status < 300 ? "answered" : "failed";
  return {
    transport,
    httpStatus: status,
    code: transport === "answered" ? null : (usageCodeOfError(error) ?? usageCodeOfStatus(status)),
    tokens: attempt.tokens,
    model: attempt.model,
  };
}

const INERT_ATTEMPT: UsageAttempt = {
  response() {},
  tokens() {},
  answered() {},
  fail() {},
};

/**
 * Refs for an operation whose sends main makes (the OpenWhispr Cloud agent's
 * steps, a look_at_screen read): one operation id, each send numbered.
 */
export function createRemoteUsageRefs({
  feature,
  correlation,
}: {
  feature: UsageFeature;
  correlation?: UsageCorrelation;
}): { readonly operationId: string; next(): UsageRef } {
  const operationId = newId();
  let attempt = 0;
  return {
    operationId,
    next: () => {
      attempt += 1;
      return { operationId, feature, ...(correlation ? { correlation } : {}), attempt };
    },
  };
}

/**
 * A fetch that is one send of `operation`: begun before, its status noted. A
 * network failure closes it; an abort leaves it open for the caller's own
 * error (our deadline or a cancel), which `end()` or the next send reads.
 */
export async function usageFetch(
  operation: UsageOperation | null | undefined,
  model: string | null | undefined,
  send: () => Promise<Response>
): Promise<Response> {
  const attempt = operation?.begin({ model }) ?? INERT_ATTEMPT;
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== "AbortError") {
      attempt.fail(asProviderError(error, { provider: "", surface: "llm" }));
    }
    throw error;
  }
  attempt.response(response.status);
  return response;
}

// ── AI SDK (chat and the assistant) ──────────────────────────────────────────

type StreamPart = { type: string; [key: string]: unknown };
interface StreamingModel {
  specificationVersion?: string;
  provider?: string;
  modelId?: string;
  supportedUrls?: unknown;
  doGenerate: (params: unknown) => unknown;
  doStream: (params: {
    abortSignal?: AbortSignal;
    [key: string]: unknown;
  }) => PromiseLike<{ stream: ReadableStream<StreamPart>; [key: string]: unknown }>;
}

/**
 * The model as streamText sees it, with every model call (a tool step, the
 * claim-check rerun, the answer at the cap) one send of `operation`: begun
 * before the request, answered at the call's `finish` part with the
 * provider's usage, failed on an error, cancelled when the turn stops.
 */
export function withUsageTracking<T>(model: T, operation: UsageOperation | null | undefined): T {
  const inner = model as unknown as StreamingModel;
  if (!operation || !inner || typeof inner.doStream !== "function") return model;
  const tracked: StreamingModel = {
    specificationVersion: inner.specificationVersion,
    provider: inner.provider,
    modelId: inner.modelId,
    supportedUrls: inner.supportedUrls,
    doGenerate: (params) => inner.doGenerate(params),
    async doStream(params) {
      const attempt = operation.begin({ model: inner.modelId ?? null });
      const signal = params?.abortSignal;
      const onAbort = () =>
        attempt.fail(Object.assign(new Error("Stopped"), { name: "AbortError" }));
      signal?.addEventListener?.("abort", onAbort, { once: true });
      let result: Awaited<ReturnType<StreamingModel["doStream"]>>;
      try {
        result = await inner.doStream(params);
      } catch (error) {
        signal?.removeEventListener?.("abort", onAbort);
        attempt.fail(error, statusOf(error));
        throw error;
      }
      let modelId: string | null = null;
      const stream = result.stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            try {
              if (part?.type === "response-metadata" && typeof part.modelId === "string") {
                modelId = part.modelId;
              } else if (part?.type === "finish") {
                attempt.answered({ tokens: tokensFromAiSdkUsage(part.usage), model: modelId });
              } else if (part?.type === "error") {
                attempt.fail(part.error, statusOf(part.error));
              }
            } catch {
              // The answer matters more than its record.
            }
            controller.enqueue(part);
          },
          flush() {
            signal?.removeEventListener?.("abort", onAbort);
            // Ended without a finish part: the stream closed, so it answered.
            attempt.answered({ model: modelId });
          },
        })
      );
      return { ...result, stream };
    },
  };
  return tracked as unknown as T;
}

function statusOf(error: unknown): number | null {
  const status = (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode;
  if (Number.isInteger(status)) return status as number;
  const alt = (error as { status?: unknown } | null)?.status;
  return Number.isInteger(alt) ? (alt as number) : null;
}
