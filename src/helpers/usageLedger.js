// Insights › AI usage, main's collector: one row per actual send to an AI
// provider (an attempt), grouped by the logical operation it belongs to, in
// History's database (usageLedgerStore.js, `usage_ledger`).
//
// Producers report where the HTTP request is made, so each send is counted
// once: main's own requests (batch speech-to-text and its retries, uploads,
// OpenWhispr Cloud, Anthropic, Copilot's session sends, the Cloud agent
// stream) through `operation()`, the renderer's (processText's providers, the
// AI SDK's model calls in chat and the assistant) through the
// `usage-attempt-begin` / `usage-attempt-finish` / `usage-operation-settle`
// IPC. Main stamps the account at begin, so a request started under one
// account stays that account's whatever happens before it finishes.
//
// - begin writes the row at dispatch (`transport = 'unknown'`), so a request
//   the app never saw finish reads as unknown; finish updates it in place
//   (idempotent: by attempt id, never a second row).
// - Its own validation, separate from "Last recorded use"
//   (connectionOutcomes.js): local models are never counted; nothing it
//   refuses or fails to store ever reaches the request.
// - Fenced: a finish can only update its row, so a row a clear removed never
//   comes back; a row whose start couldn't be stored is written whole at
//   finish only if nothing was cleared in between.
// - Credential generations (which key a request ran on, never the key) are
//   bumped by environment.js's onSecretChanged; Reset app data clears all.
// - The history estimate: once per step-history owner, from the steps History
//   kept, in checkpoints (usageLedgerStore.importHistoryBatch).
//
// Logs carry the feature, provider, transport and code, and counts; never
// text, a model reply, a URL or a key.

const crypto = require("crypto");
const {
  USAGE_APP_OUTCOMES,
  USAGE_NOT_COVERED,
  USAGE_TRANSPORTS,
  fallbackConnectionRef,
  isLocalUsageProvider,
  isUsageFeature,
  normalizeUsageProvider,
  sanitizeConnectionRef,
  sanitizeUsageCode,
  sanitizeUsageModel,
  tokenCount,
  usageCodeOfError,
  usageTransportOfError,
} = require("./usageLedgerShared.js");
const { descriptorSlot } = require("./connectionOutcomeTargets.js");
const { sourcesOf } = require("./connectionChecks");
const { accountIdOfOwner } = require("./usageLedgerStore");

const SCOPE = "usage";
const ID_PATTERN = /^[A-Za-z0-9._:-]{8,80}$/;
const TURN_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9-]{8,80}$/;
const MAX_ATTEMPT = 1000;
const MAX_AUDIO_MS = 24 * 60 * 60 * 1000;
// A send's timings (upload, headers, the provider's processing): at most a day.
const MAX_TIMING_MS = 24 * 60 * 60 * 1000;
// Attempts begun but not finished, kept to fence their finish. A request
// that never finishes ages out; its row stays `unknown`.
const MAX_PENDING = 2000;
// A renderer reads the same clock a moment earlier.
const START_SLACK_MS = 60_000;
const FUTURE_SLACK_MS = 5000;
const BROADCAST_INTERVAL_MS = 2000;
const BACKFILL_BATCH = 500;
const RANGES = new Set([7, 30, 90, "month"]);

const isPositiveInt = (value) => Number.isInteger(value) && value > 0;

function boundedInt(value, max) {
  return Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : null;
}

function validTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return {};
  return {
    input_tokens: tokenCount(tokens.input),
    output_tokens: tokenCount(tokens.output),
    cache_read_tokens: tokenCount(tokens.cacheRead),
    cache_write_tokens: tokenCount(tokens.cacheWrite),
    reasoning_tokens: tokenCount(tokens.reasoning),
  };
}

function validCorrelation(correlation) {
  const value = correlation && typeof correlation === "object" ? correlation : {};
  return {
    transcription_id: isPositiveInt(value.transcriptionId) ? value.transcriptionId : null,
    client_transcription_id:
      typeof value.clientTranscriptionId === "string" &&
      CLIENT_ID_PATTERN.test(value.clientTranscriptionId)
        ? value.clientTranscriptionId
        : null,
    conversation_id: isPositiveInt(value.conversationId) ? value.conversationId : null,
    turn_ref:
      typeof value.turnRef === "string" && TURN_PATTERN.test(value.turnRef) ? value.turnRef : null,
  };
}

/** The finish of a send as a row patch, or null when it isn't one. */
function validFinish(patch, at) {
  if (!patch || typeof patch !== "object") return null;
  if (!USAGE_TRANSPORTS.includes(patch.transport) || patch.transport === "unknown") return null;
  const httpStatus =
    Number.isInteger(patch.httpStatus) && patch.httpStatus >= 100 && patch.httpStatus <= 599
      ? patch.httpStatus
      : null;
  return {
    finished_at_ms: at,
    transport: patch.transport,
    http_status: httpStatus,
    code: sanitizeUsageCode(patch.code),
    app_outcome: USAGE_APP_OUTCOMES.includes(patch.appOutcome) ? patch.appOutcome : null,
    model: sanitizeUsageModel(patch.model),
    audio_ms: boundedInt(patch.audioMs, MAX_AUDIO_MS),
    upload_ms: boundedInt(patch.uploadMs, MAX_TIMING_MS),
    headers_ms: boundedInt(patch.headersMs, MAX_TIMING_MS),
    server_ms: boundedInt(patch.serverMs, MAX_TIMING_MS),
    ...validTokens(patch.tokens),
  };
}

/**
 * The collector over a store (createDatabaseUsageStore). Never throws.
 *
 * @param {object} deps
 * @param {object} deps.store
 * @param {() => string | null} [deps.getOwner] step history's owner (`account:<id>` / `signed-out`)
 * @param {object} [deps.logger]
 * @param {() => void} [deps.emit] `usage-ledger-changed`, throttled
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.newId]
 */
function createUsageLedger({
  store,
  getOwner = () => null,
  logger = null,
  emit = () => {},
  now = Date.now,
  newId = () => crypto.randomUUID(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  yieldTurn = () => new Promise((resolve) => setImmediate(resolve)),
}) {
  const pending = new Map();
  const backfills = new Map();
  let broadcastTimer = null;
  let lastBroadcastAt = -Infinity;

  const log = (level, message, meta) => {
    try {
      logger?.[level]?.(message, meta, SCOPE);
    } catch {
      // Logging never costs a request.
    }
  };

  function storage(operation, fn, fallback) {
    try {
      return fn();
    } catch (error) {
      // History's database may be closed (Reset app data) or without the table.
      log("warn", "AI usage not stored", { operation, code: error?.code ?? null });
      return fallback;
    }
  }

  function changed() {
    try {
      const wait = lastBroadcastAt + BROADCAST_INTERVAL_MS - now();
      if (wait <= 0 && !broadcastTimer) {
        lastBroadcastAt = now();
        emit();
        return;
      }
      if (broadcastTimer) return;
      broadcastTimer = setTimer(
        () => {
          broadcastTimer = null;
          lastBroadcastAt = now();
          try {
            emit();
          } catch {
            // A window that's going away must not cost anything.
          }
        },
        Math.max(0, wait)
      );
      broadcastTimer?.unref?.();
    } catch {
      // A broadcast never costs a request.
    }
  }

  function currentAccountId() {
    try {
      return accountIdOfOwner(getOwner());
    } catch {
      return null;
    }
  }

  function credentialGenerationFor(connectionRef, slot) {
    const resolved = descriptorSlot(connectionRef, slot ?? null);
    if (!resolved) return null;
    return storage("generation", () => store.credentialGeneration(sourcesOf(resolved)), null);
  }

  /**
   * A send is about to go out: its row, `unknown` until it finishes. Returns
   * the attempt id, or null when it isn't counted (a local model, a feature
   * or provider that isn't one).
   */
  function begin(input) {
    try {
      if (!input || typeof input !== "object") return null;
      if (!isUsageFeature(input.feature)) return null;
      if (isLocalUsageProvider(input.provider)) return null;
      const provider = normalizeUsageProvider(input.provider);
      const at = now();
      const attemptId =
        typeof input.attemptId === "string" && ID_PATTERN.test(input.attemptId)
          ? input.attemptId
          : newId();
      if (pending.has(attemptId)) return attemptId;
      const operationId =
        typeof input.operationId === "string" && ID_PATTERN.test(input.operationId)
          ? input.operationId
          : attemptId;
      const attempt =
        Number.isInteger(input.attempt) && input.attempt >= 1
          ? Math.min(input.attempt, MAX_ATTEMPT)
          : 1;
      const connectionRef =
        sanitizeConnectionRef(input.connectionRef) ?? fallbackConnectionRef(provider);
      const startedAt =
        Number.isFinite(input.startedAtMs) &&
        input.startedAtMs >= at - START_SLACK_MS &&
        input.startedAtMs <= at + FUTURE_SLACK_MS
          ? Math.round(input.startedAtMs)
          : at;
      const row = {
        attempt_id: attemptId,
        operation_id: operationId,
        attempt,
        account_id: currentAccountId(),
        started_at_ms: startedAt,
        feature: input.feature,
        provider,
        connection_ref: connectionRef,
        credential_generation: credentialGenerationFor(connectionRef, input.slot),
        model: sanitizeUsageModel(input.model),
        transport: "unknown",
        audio_ms: boundedInt(input.audioMs, MAX_AUDIO_MS),
        ...validCorrelation(input.correlation),
      };
      const epoch = storage("epoch", () => store.clearEpoch(), 0);
      const stored = storage("begin", () => (store.insertRow(row), true), false);
      pending.set(attemptId, { row, stored, epoch });
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
      if (stored) changed();
      return attemptId;
    } catch {
      return null;
    }
  }

  /** How a send ended. Updates its own row only; true when stored. Never throws. */
  function finish(attemptId, patch) {
    try {
      if (typeof attemptId !== "string" || !ID_PATTERN.test(attemptId)) return false;
      const values = validFinish(patch, now());
      if (!values) return false;
      const entry = pending.get(attemptId);
      pending.delete(attemptId);
      let changes = storage("finish", () => store.finishRow(attemptId, values), 0);
      if (
        changes === 0 &&
        entry &&
        !entry.stored &&
        entry.epoch === storage("epoch", () => store.clearEpoch(), -1)
      ) {
        // Its start never reached the table (the database was busy): the
        // whole row now, unless a clear came in between.
        const row = { ...entry.row };
        for (const [key, value] of Object.entries(values)) if (value !== null) row[key] = value;
        changes = storage("finish", () => store.insertRow(row), 0);
      }
      const stored = changes > 0;
      log("debug", "AI usage recorded", {
        feature: entry?.row.feature ?? null,
        provider: entry?.row.provider ?? null,
        attempt: entry?.row.attempt ?? null,
        transport: values.transport,
        httpStatus: values.http_status,
        code: values.code,
        stored,
      });
      if (stored) changed();
      return stored;
    } catch {
      return false;
    }
  }

  /** What our own checks made of an operation's answered reply. Never throws. */
  function settle(operationId, settlement) {
    try {
      if (typeof operationId !== "string" || !ID_PATTERN.test(operationId)) return false;
      const appOutcome = settlement?.appOutcome;
      if (!USAGE_APP_OUTCOMES.includes(appOutcome)) return false;
      const code = sanitizeUsageCode(settlement?.code);
      const stored =
        storage("settle", () => store.settle(operationId, { appOutcome, code }), 0) > 0;
      if (stored) changed();
      return stored;
    } catch {
      return false;
    }
  }

  function attemptHandle(attemptId) {
    let done = false;
    const end = (patch) => {
      if (done || !attemptId) return false;
      done = true;
      return finish(attemptId, patch);
    };
    return {
      id: attemptId,
      /** The provider answered (any status): 2xx is `answered`, else `failed` with its code. */
      answered({
        httpStatus = null,
        code = null,
        tokens = null,
        model,
        audioMs,
        uploadMs,
        headersMs,
        serverMs,
      } = {}) {
        const failed = Number.isInteger(httpStatus) && httpStatus >= 400;
        return end({
          transport: failed ? "failed" : "answered",
          httpStatus,
          code,
          tokens,
          model,
          audioMs,
          uploadMs,
          headersMs,
          serverMs,
        });
      },
      /** The send threw: cancelled, timed out or failed, by the error. */
      failed(error, { httpStatus = null, transport } = {}) {
        return end({
          transport: transport ?? usageTransportOfError(error),
          httpStatus,
          code: usageCodeOfError(error),
        });
      },
      finish: end,
      get finished() {
        return done;
      },
    };
  }

  /**
   * A main-process operation: each `begin()` is one send, numbered from 1,
   * under the same operation id. `spec` is begin's input without the
   * attempt fields; `ref` (a renderer's operation crossing IPC) supplies the
   * operation id, the feature and the correlation when valid.
   */
  function operation(spec = {}, ref = null) {
    const fromRef = ref && typeof ref === "object" ? ref : {};
    const operationId =
      typeof fromRef.operationId === "string" && ID_PATTERN.test(fromRef.operationId)
        ? fromRef.operationId
        : typeof spec.operationId === "string" && ID_PATTERN.test(spec.operationId)
          ? spec.operationId
          : newId();
    const feature = isUsageFeature(fromRef.feature) ? fromRef.feature : spec.feature;
    const correlation = { ...(spec.correlation || {}), ...(fromRef.correlation || {}) };
    // A renderer that counts its own sends (the Cloud agent's steps) says
    // which one this is.
    let ordinal =
      Number.isInteger(fromRef.attempt) && fromRef.attempt >= 1
        ? Math.min(fromRef.attempt, MAX_ATTEMPT) - 1
        : 0;
    return {
      operationId,
      feature,
      begin(extra = {}) {
        ordinal += 1;
        return attemptHandle(
          begin({ ...spec, ...extra, feature, correlation, operationId, attempt: ordinal })
        );
      },
      settle: (settlement) => settle(operationId, settlement),
    };
  }

  /** environment.js's onSecretChanged: which key later requests run on. */
  function noteSecretsChanged(change) {
    try {
      const names = (Array.isArray(change?.names) ? change.names : []).filter(
        (name) => typeof name === "string"
      );
      if (names.length > 0) {
        storage("generation", () => store.bumpCredentialGenerations(names), undefined);
      }
      if (change?.all) {
        // Reset app data: nothing recorded stays.
        pending.clear();
        storage("clear", () => store.clearAll(), 0);
        changed();
      }
    } catch {
      // A key save never fails for this.
    }
  }

  /** The history estimate for the owner in view, once (single-flight per owner). */
  function ensureHistoryEstimate(owner) {
    if (typeof owner !== "string" || !owner) return Promise.resolve(0);
    if (backfills.has(owner)) return backfills.get(owner);
    const run = (async () => {
      let total = 0;
      for (;;) {
        const result = storage(
          "estimate",
          () => store.importHistoryBatch(owner, { batchSize: BACKFILL_BATCH, nowMs: now() }),
          { done: true, imported: 0 }
        );
        total += result.imported;
        if (result.done) break;
        await yieldTurn();
      }
      if (total > 0) log("info", "AI usage history estimate imported", { rows: total });
      return total;
    })().finally(() => backfills.delete(owner));
    backfills.set(owner, run);
    return run;
  }

  /** The range a summary covers: [startMs, endMs) in local days, today included. */
  function rangeWindow(range, at = now()) {
    const today = new Date(at);
    const start =
      range === "month"
        ? new Date(today.getFullYear(), today.getMonth(), 1)
        : new Date(today.getFullYear(), today.getMonth(), today.getDate() - (range - 1));
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const days = [];
    for (
      let day = new Date(start);
      day < end;
      day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)
    ) {
      days.push(dateKey(day));
    }
    return {
      key: range,
      startMs: start.getTime(),
      endMs: end.getTime(),
      startDate: days[0],
      endDate: days[days.length - 1],
      days,
    };
  }

  /** IPC `usage-summary`: `{ range: 7 | 30 | 90 | "month" }`. */
  async function summary(request) {
    const range = RANGES.has(request?.range) ? request.range : 30;
    let owner = null;
    try {
      owner = getOwner();
    } catch {
      owner = null;
    }
    await ensureHistoryEstimate(owner);
    const window = rangeWindow(range);
    const data = store.summary({
      startMs: window.startMs,
      endMs: window.endMs,
      startDate: window.startDate,
      endDate: window.endDate,
    });
    return {
      range: { key: range, startMs: window.startMs, endMs: window.endMs, days: window.days },
      ...data,
      coverage: { ...data.coverage, notCovered: [...USAGE_NOT_COVERED] },
    };
  }

  return {
    begin,
    finish,
    settle,
    operation,
    noteSecretsChanged,
    ensureHistoryEstimate,
    rangeWindow,
    summary,
    /** Attempts begun and not finished (tests). */
    pendingCount: () => pending.size,
  };
}

function dateKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** History's database as the collector's store. */
function createDatabaseUsageStore(getDatabase) {
  const database = () => {
    const manager = getDatabase();
    if (!manager) throw new Error("Database not initialized");
    return manager;
  };
  return {
    insertRow: (row) => database().insertUsageRow(row),
    finishRow: (attemptId, patch) => database().finishUsageRow(attemptId, patch),
    settle: (operationId, settlement) => database().settleUsageOperation(operationId, settlement),
    credentialGeneration: (names) => database().usageCredentialGeneration(names),
    bumpCredentialGenerations: (names) => database().bumpUsageCredentialGenerations(names),
    clearEpoch: () => database().usageLedgerClearEpoch ?? 0,
    clearAll: () => database().clearAllUsage(),
    importHistoryBatch: (owner, options) => database().importUsageHistoryBatch(owner, options),
    summary: (range) => database().getUsageSummary(range),
  };
}

/**
 * IPC: `usage-attempt-begin` / `usage-attempt-finish` /
 * `usage-operation-settle` (a renderer's sends; fire and forget, main stamps
 * the account), `usage-summary` (Insights › AI usage), and the throttled
 * `usage-ledger-changed` broadcast after writes.
 */
function registerUsageLedgerIpc({
  ipcMain,
  getDatabase,
  getOwner,
  logger = null,
  // Required here, not at load: environment.js reads Electron's app paths.
  onSecretChanged = require("./environment").onSecretChanged,
  emit = () => require("./windowBroadcast").broadcastToWindows("usage-ledger-changed", {}),
}) {
  const ledger = createUsageLedger({
    store: createDatabaseUsageStore(getDatabase),
    getOwner,
    logger,
    emit,
  });
  onSecretChanged?.((change) => ledger.noteSecretsChanged(change));
  ipcMain.on("usage-attempt-begin", (_event, input) => {
    ledger.begin(input);
  });
  ipcMain.on("usage-attempt-finish", (_event, attemptId, patch) => {
    ledger.finish(attemptId, patch);
  });
  ipcMain.on("usage-operation-settle", (_event, operationId, settlement) => {
    ledger.settle(operationId, settlement);
  });
  ipcMain.handle("usage-summary", async (_event, request) => {
    try {
      return { success: true, summary: await ledger.summary(request) };
    } catch (error) {
      log(logger, "AI usage summary failed", error);
      return { success: false, code: error?.code ?? "USAGE_SUMMARY_FAILED" };
    }
  });
  return ledger;
}

function log(logger, message, error) {
  try {
    logger?.warn?.(message, { code: error?.code ?? null }, SCOPE);
  } catch {
    // Logging never costs a read.
  }
}

module.exports = {
  createDatabaseUsageStore,
  createUsageLedger,
  registerUsageLedgerIpc,
};
