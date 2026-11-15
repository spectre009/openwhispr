// Insights › AI usage's storage: the `usage_ledger` table in History's
// database, one row per send to an AI provider, and the SQL that reads it.
// usageLedger.js (main's collector) is the only writer of live rows;
// database.js calls the clear, prune and account functions inside its own
// transactions (Clear history, retention, account deletion).
//
// Numbers and ids only: never text, prompts, bodies, URLs, headers or error
// messages. Times are UTC epoch milliseconds (64-bit integers).

const { parseDbTimestamp } = require("./dbTimestamp");
const {
  USAGE_COLLECTOR_VERSION,
  USAGE_NETWORK_CODES,
  USAGE_SPEECH_FEATURES,
  fallbackConnectionRef,
  isLocalUsageProvider,
  normalizeUsageProvider,
  sanitizeUsageModel,
} = require("./usageLedgerShared.js");

/** How long a row is ever kept, whatever the transcript retention says. */
const USAGE_MAX_AGE_DAYS = 400;
const DAY_MS = 24 * 60 * 60 * 1000;
const HWM_KEY = "backfill:hwm";
const RECENT_PROBLEMS = 20;

const ACCOUNT_OWNER_PREFIX = "account:";
const SIGNED_OUT_OWNER = "signed-out";

/** Step history's owner (`account:<id>` / `signed-out`) as a row's account. */
function accountIdOfOwner(owner) {
  if (typeof owner !== "string") return null;
  return owner.startsWith(ACCOUNT_OWNER_PREFIX) && owner.length > ACCOUNT_OWNER_PREFIX.length
    ? owner.slice(ACCOUNT_OWNER_PREFIX.length)
    : null;
}

/** A row's account as step history's owner key. */
function ownerOfAccountId(accountId) {
  return typeof accountId === "string" && accountId
    ? `${ACCOUNT_OWNER_PREFIX}${accountId}`
    : SIGNED_OUT_OWNER;
}

// The step kinds History recorded a provider for, as the features they count under.
const STEP_FEATURES = Object.freeze({
  stt: "recognition",
  cleanup: "cleanup",
  style: "styles",
  translation: "translation",
  agent: "assistant",
});

const speechList = USAGE_SPEECH_FEATURES.map((feature) => `'${feature}'`).join(", ");
const networkList = USAGE_NETWORK_CODES.map((code) => `'${code}'`).join(", ");
const PROBLEM_SQL = "(u.transport IN ('failed', 'timeout') OR u.app_outcome = 'rejected')";
const PROBLEM_CODE_SQL = `COALESCE(u.code, CASE
  WHEN u.app_outcome = 'rejected' THEN 'OUTPUT_REJECTED'
  WHEN u.transport = 'timeout' THEN 'PROVIDER_TIMEOUT'
  ELSE 'PROVIDER_ERROR' END)`;
// A send that says its operation met the network rather than the provider:
// our deadline or a stall (`timeout`), or a failure to connect at all.
const STALLED_SEND_SQL = `(s.transport = 'timeout'
  OR (s.transport = 'failed' AND s.code IN (${networkList})))`;
// Response times: answered sends, never one of a stalled operation (`stalled`,
// the CTE STALLED_CTE defines).
const DURATION_SQL = `CASE WHEN u.quality = 'observed' AND u.transport = 'answered'
  AND u.finished_at_ms IS NOT NULL AND u.finished_at_ms >= u.started_at_ms
  AND u.operation_id NOT IN (SELECT operation_id FROM stalled)
  THEN u.finished_at_ms - u.started_at_ms END`;
const LOCAL_DAY_SQL = "date(u.started_at_ms / 1000, 'unixepoch', 'localtime')";

// The send timings a row may carry (nullable, ms); added to older tables.
const TIMING_COLUMNS = ["upload_ms", "headers_ms", "server_ms"];

/**
 * Creates the tables (idempotent) and, the first time, records the step id
 * the history estimate stops at: every step at or below it was written
 * before live capture began, so the estimate and live rows never overlap.
 */
function initUsageLedgerSchema(db, { stepHistoryReady = false } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id TEXT NOT NULL UNIQUE,
      operation_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      account_id TEXT,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      feature TEXT NOT NULL,
      provider TEXT NOT NULL,
      connection_ref TEXT,
      credential_generation INTEGER,
      model TEXT,
      transport TEXT NOT NULL DEFAULT 'unknown',
      http_status INTEGER,
      code TEXT,
      app_outcome TEXT,
      audio_ms INTEGER,
      upload_ms INTEGER,
      headers_ms INTEGER,
      server_ms INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens INTEGER,
      quality TEXT NOT NULL DEFAULT 'observed',
      collector_version INTEGER NOT NULL,
      transcription_id INTEGER,
      client_transcription_id TEXT,
      conversation_id INTEGER,
      turn_ref TEXT,
      source_step_id INTEGER UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_usage_ledger_started ON usage_ledger(started_at_ms);
    CREATE INDEX IF NOT EXISTS idx_usage_ledger_operation ON usage_ledger(operation_id, attempt);
    CREATE INDEX IF NOT EXISTS idx_usage_ledger_account ON usage_ledger(account_id, started_at_ms);
    CREATE TABLE IF NOT EXISTS usage_ledger_state (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
  `);
  const columns = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('usage_ledger')")
      .all()
      .map((row) => row.name)
  );
  for (const column of TIMING_COLUMNS) {
    if (!columns.has(column)) db.exec(`ALTER TABLE usage_ledger ADD COLUMN ${column} INTEGER`);
  }
  let highWater = 0;
  if (stepHistoryReady) {
    highWater = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM transcription_steps").get().id;
  }
  db.prepare("INSERT OR IGNORE INTO usage_ledger_state (key, value) VALUES (?, ?)").run(
    HWM_KEY,
    highWater
  );
}

function readState(db, key) {
  const row = db.prepare("SELECT value FROM usage_ledger_state WHERE key = ?").get(key);
  return row ? row.value : null;
}

function writeState(db, key, value) {
  db.prepare(
    `INSERT INTO usage_ledger_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

// ── Live rows ────────────────────────────────────────────────────────────────

const ROW_COLUMNS = [
  "attempt_id",
  "operation_id",
  "attempt",
  "account_id",
  "started_at_ms",
  "finished_at_ms",
  "feature",
  "provider",
  "connection_ref",
  "credential_generation",
  "model",
  "transport",
  "http_status",
  "code",
  "app_outcome",
  "audio_ms",
  "upload_ms",
  "headers_ms",
  "server_ms",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "quality",
  "collector_version",
  "transcription_id",
  "client_transcription_id",
  "conversation_id",
  "turn_ref",
];

function rowValues(row) {
  return ROW_COLUMNS.map((column) => (row[column] === undefined ? null : row[column]));
}

/** A row written at dispatch (or whole, when its start wasn't stored). Never overwrites. */
function insertUsageRow(db, row) {
  return db
    .prepare(
      `INSERT INTO usage_ledger (${ROW_COLUMNS.join(", ")})
       VALUES (${ROW_COLUMNS.map(() => "?").join(", ")})
       ON CONFLICT(attempt_id) DO NOTHING`
    )
    .run(...rowValues({ quality: "observed", collector_version: USAGE_COLLECTOR_VERSION, ...row }))
    .changes;
}

/**
 * How a send ended, on the row its start wrote: only an observed row, never
 * one a clear removed (an update can't bring a row back). Fields left
 * undefined keep what the row has.
 */
function finishUsageRow(db, attemptId, patch) {
  return db
    .prepare(
      `UPDATE usage_ledger SET
         finished_at_ms = COALESCE(?, finished_at_ms),
         transport = COALESCE(?, transport),
         http_status = COALESCE(?, http_status),
         code = COALESCE(?, code),
         app_outcome = COALESCE(?, app_outcome),
         model = COALESCE(?, model),
         audio_ms = COALESCE(?, audio_ms),
         upload_ms = COALESCE(?, upload_ms),
         headers_ms = COALESCE(?, headers_ms),
         server_ms = COALESCE(?, server_ms),
         input_tokens = COALESCE(?, input_tokens),
         output_tokens = COALESCE(?, output_tokens),
         cache_read_tokens = COALESCE(?, cache_read_tokens),
         cache_write_tokens = COALESCE(?, cache_write_tokens),
         reasoning_tokens = COALESCE(?, reasoning_tokens)
       WHERE attempt_id = ? AND quality = 'observed'`
    )
    .run(
      patch.finished_at_ms ?? null,
      patch.transport ?? null,
      patch.http_status ?? null,
      patch.code ?? null,
      patch.app_outcome ?? null,
      patch.model ?? null,
      patch.audio_ms ?? null,
      patch.upload_ms ?? null,
      patch.headers_ms ?? null,
      patch.server_ms ?? null,
      patch.input_tokens ?? null,
      patch.output_tokens ?? null,
      patch.cache_read_tokens ?? null,
      patch.cache_write_tokens ?? null,
      patch.reasoning_tokens ?? null,
      attemptId
    ).changes;
}

/**
 * What our own checks made of an operation's reply: the last answered send
 * of the operation (the one whose reply was checked). A rejection keeps its
 * code; an accepted reply keeps the transport's.
 */
function settleUsageOperation(db, operationId, { appOutcome, code = null }) {
  return db
    .prepare(
      `UPDATE usage_ledger SET
         app_outcome = ?,
         code = CASE WHEN ? = 'rejected' THEN COALESCE(?, code) ELSE code END
       WHERE id = (
         SELECT id FROM usage_ledger
         WHERE operation_id = ? AND quality = 'observed' AND transport = 'answered'
         ORDER BY attempt DESC, id DESC LIMIT 1
       )`
    )
    .run(appOutcome, appOutcome, code, operationId).changes;
}

// ── Clearing ─────────────────────────────────────────────────────────────────

// The estimate of these owners is never imported again: History's own clear
// took their steps (or they belong to rows that just went).
function markBackfillDone(db, owners) {
  const highWater = readState(db, HWM_KEY) ?? 0;
  for (const owner of owners) writeState(db, `backfill:${owner}`, highWater);
}

/** Clear history: the rows History shows (the account in view's and unattributed ones). */
function clearUsageInView(db, visibleAccountId) {
  const removed = db
    .prepare("DELETE FROM usage_ledger WHERE account_id IS NULL OR account_id = ?")
    .run(visibleAccountId).changes;
  markBackfillDone(db, [
    SIGNED_OUT_OWNER,
    ...(visibleAccountId ? [ownerOfAccountId(visibleAccountId)] : []),
  ]);
  return removed;
}

/** Account deletion: that account's rows, and its estimate is never imported again. */
function deleteAccountUsage(db, accountId) {
  const removed = db
    .prepare("DELETE FROM usage_ledger WHERE account_id = ?")
    .run(accountId).changes;
  markBackfillDone(db, [ownerOfAccountId(accountId)]);
  return removed;
}

/** Reset app data: everything, the estimate included. */
function clearAllUsage(db) {
  const removed = db.prepare("DELETE FROM usage_ledger").run().changes;
  db.prepare("DELETE FROM usage_ledger_state WHERE key LIKE 'backfill:%' AND key != ?").run(
    HWM_KEY
  );
  // Every owner's history counts as imported from here on.
  writeState(db, "backfill:all-cleared", readState(db, HWM_KEY) ?? 0);
  return removed;
}

/** Transcript retention: the rows in view that started before the cutoff. */
function pruneUsageInView(db, cutoffMs, visibleAccountId) {
  return db
    .prepare(
      "DELETE FROM usage_ledger WHERE started_at_ms < ? AND (account_id IS NULL OR account_id = ?)"
    )
    .run(cutoffMs, visibleAccountId).changes;
}

/** The cap every row lives under, whoever owns it. */
function pruneUsageOlderThanCap(db, nowMs) {
  return db
    .prepare("DELETE FROM usage_ledger WHERE started_at_ms < ?")
    .run(nowMs - USAGE_MAX_AGE_DAYS * DAY_MS).changes;
}

// ── Credential generations ───────────────────────────────────────────────────

/** The sum of the named secrets' generations: which key a request ran on, never the key. */
function credentialGeneration(db, names) {
  let total = 0;
  for (const name of names) total += readState(db, `credgen:${name}`) ?? 0;
  return total;
}

function bumpCredentialGenerations(db, names) {
  const bump = db.prepare(
    `INSERT INTO usage_ledger_state (key, value) VALUES (?, 1)
     ON CONFLICT(key) DO UPDATE SET value = value + 1`
  );
  db.transaction(() => {
    for (const name of names) bump.run(`credgen:${name}`);
  })();
}

// ── History estimate ─────────────────────────────────────────────────────────

/**
 * One transactional checkpoint of the history estimate for `owner`: the next
 * `batchSize` surviving steps at or below the high-water mark, as `inferred`
 * rows keyed by their step id (re-running imports nothing twice). Re-reads
 * its progress inside the transaction, so a clear in between (which marks the
 * owner done) stops it. Returns `{ done, imported }`.
 */
function importHistoryBatch(db, owner, { batchSize = 500, nowMs = Date.now() } = {}) {
  return db.transaction(() => {
    const highWater = readState(db, HWM_KEY) ?? 0;
    const key = `backfill:${owner}`;
    const through = Math.max(readState(db, key) ?? 0, readState(db, "backfill:all-cleared") ?? 0);
    if (through >= highWater) return { done: true, imported: 0 };
    const rows = db
      .prepare(
        `SELECT s.id, s.transcription_id, s.kind, s.provider, s.model, s.detail, s.created_at,
                t.audio_duration_ms, t.provider AS row_provider
         FROM transcription_steps s
         JOIN transcriptions t ON t.id = s.transcription_id
         WHERE s.owner = ? AND s.id > ? AND s.id <= ?
           AND s.kind IN ('stt', 'cleanup', 'style', 'translation', 'agent')
           AND s.provider IS NOT NULL
         ORDER BY s.id LIMIT ?`
      )
      .all(owner, through, highWater, batchSize);
    const insert = db.prepare(
      `INSERT OR IGNORE INTO usage_ledger (
         attempt_id, operation_id, attempt, account_id, started_at_ms, feature, provider,
         connection_ref, model, transport, audio_ms, quality, collector_version,
         transcription_id, source_step_id
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'unknown', ?, 'inferred', ?, ?, ?)`
    );
    const oldest = nowMs - USAGE_MAX_AGE_DAYS * DAY_MS;
    const accountId = accountIdOfOwner(owner);
    let imported = 0;
    for (const step of rows) {
      const feature = STEP_FEATURES[step.kind];
      if (!feature || isLocalUsageProvider(step.provider)) continue;
      if (step.kind === "stt" && isReusedStt(step.detail)) continue;
      const startedAt = parseDbTimestamp(step.created_at)?.getTime();
      if (!Number.isFinite(startedAt) || startedAt < oldest) continue;
      // Cloud's speech-to-text step names the backend Cloud used; the row says Cloud.
      const provider =
        step.kind === "stt" && step.row_provider === "openwhispr"
          ? "openwhispr"
          : normalizeUsageProvider(step.provider);
      const audioMs =
        feature === "recognition" && Number.isInteger(step.audio_duration_ms)
          ? Math.max(0, step.audio_duration_ms)
          : null;
      imported += insert.run(
        `history:${step.id}`,
        `history:${step.id}`,
        accountId,
        startedAt,
        feature,
        provider,
        fallbackConnectionRef(provider),
        sanitizeUsageModel(step.model),
        audioMs,
        USAGE_COLLECTOR_VERSION,
        step.transcription_id,
        step.id
      ).changes;
    }
    const next = rows.length < batchSize ? highWater : rows[rows.length - 1].id;
    writeState(db, key, next);
    return { done: next >= highWater, imported };
  })();
}

function isReusedStt(detail) {
  if (typeof detail !== "string" || !detail) return false;
  try {
    return !!JSON.parse(detail)?.reused;
  } catch {
    return false;
  }
}

// ── Summary ──────────────────────────────────────────────────────────────────

const connectionKey = (provider, connectionRef) => `${provider}|${connectionRef ?? ""}`;
const int = (value) => (Number.isFinite(value) ? Math.round(value) : 0);
const orNull = (value) => (Number.isFinite(value) ? Math.round(value) : null);
const noStalls = () => ({ operations: 0, totalMs: 0, leftOut: 0, speech: 0 });

// The median of `column` per (provider, ref) over CTE `d`, as `<name>`.
const medianCtes = (column, name) => `
  r_${name} AS (
    SELECT provider, ref, ${column},
           ROW_NUMBER() OVER (PARTITION BY provider, ref ORDER BY ${column}) AS rn,
           COUNT(*) OVER (PARTITION BY provider, ref) AS n
    FROM d WHERE ${column} IS NOT NULL
  ),
  ${name} AS (
    SELECT provider, ref, MAX(CASE WHEN rn = (n + 1) / 2 THEN ${column} END) AS median
    FROM r_${name} GROUP BY provider, ref
  )`;

/**
 * Insights › AI usage for one range, computed in SQL over the rows in view
 * (`(account_id IS NULL OR account_id = visibleAccountId)`, History's rule).
 * Observed and estimated (inferred) numbers are kept apart; the busiest
 * minute and response times come from observed rows only. Dictations and
 * speaking time come from the Insights counters, never from speech-to-text
 * sends (a retry or Re-transcribe isn't more speaking).
 *
 * An operation is stalled when any of its sends timed out (our deadline or
 * the stall watch) or failed to reach the provider; it's judged whole, over
 * its sends in view whenever they started, for every operation with a send
 * in range. Response times (medians, p95, slowest, the chart, upload and
 * provider times) leave out every send of a stalled operation; its usage
 * (requests, audio, tokens) still counts. `stalled` (overall and per
 * connection): how many such operations, their total time (first send's
 * start to the last finish), how many of their answered sends in range were
 * left out of response times, and how many were speech-to-text.
 */
function readUsageSummary(
  db,
  { startMs, endMs, startDate, endDate, visibleAccountId = null, hasAnalytics = true }
) {
  const scope = "(u.account_id IS NULL OR u.account_id = ?)";
  const where = `${scope} AND u.started_at_ms >= ? AND u.started_at_ms < ?`;
  const params = [visibleAccountId, startMs, endMs];
  const stalledCte = `stalled AS (
    SELECT DISTINCT s.operation_id FROM usage_ledger s
    WHERE (s.account_id IS NULL OR s.account_id = ?) AND s.quality = 'observed'
      AND ${STALLED_SEND_SQL}
      AND s.operation_id IN (SELECT u.operation_id FROM usage_ledger u WHERE ${where})
  )`;
  const stalledParams = [visibleAccountId, ...params];

  const totals = db
    .prepare(
      `SELECT
         SUM(u.quality = 'observed') AS requests,
         SUM(u.quality = 'observed' AND u.feature NOT IN (${speechList})) AS model_requests,
         SUM(u.quality = 'observed' AND u.feature IN (${speechList})) AS speech_requests,
         SUM(CASE WHEN u.quality = 'observed' AND u.transport = 'answered'
                   AND u.feature IN (${speechList}) THEN COALESCE(u.audio_ms, 0) ELSE 0 END) AS audio_ms,
         SUM(u.quality = 'observed' AND ${PROBLEM_SQL}) AS problems,
         SUM(u.quality = 'observed' AND u.transport = 'cancelled') AS cancelled,
         SUM(u.quality = 'observed' AND u.transport = 'unknown') AS unknown,
         SUM(u.quality = 'observed' AND u.finished_at_ms IS NULL) AS unknown_durations,
         SUM(u.quality = 'observed'
             AND (u.input_tokens IS NOT NULL OR u.output_tokens IS NOT NULL)) AS with_tokens,
         SUM(u.quality = 'observed' AND u.feature NOT IN (${speechList})
             AND (u.input_tokens IS NOT NULL OR u.output_tokens IS NOT NULL)) AS model_with_tokens,
         SUM(CASE WHEN u.quality = 'observed' THEN u.input_tokens END) AS input_tokens,
         SUM(CASE WHEN u.quality = 'observed' THEN u.output_tokens END) AS output_tokens,
         SUM(CASE WHEN u.quality = 'observed' THEN u.cache_read_tokens END) AS cache_read_tokens,
         SUM(CASE WHEN u.quality = 'observed' THEN u.cache_write_tokens END) AS cache_write_tokens,
         SUM(CASE WHEN u.quality = 'observed' THEN u.reasoning_tokens END) AS reasoning_tokens,
         SUM(u.quality = 'inferred') AS est_requests,
         SUM(u.quality = 'inferred' AND u.feature NOT IN (${speechList})) AS est_model_requests,
         SUM(u.quality = 'inferred' AND u.feature IN (${speechList})) AS est_speech_requests,
         SUM(CASE WHEN u.quality = 'inferred' AND u.feature IN (${speechList})
                  THEN COALESCE(u.audio_ms, 0) ELSE 0 END) AS est_audio_ms
       FROM usage_ledger u WHERE ${where}`
    )
    .get(...params);

  const overallMedian = db
    .prepare(
      `WITH ${stalledCte},
            d AS (SELECT ${DURATION_SQL} AS ms FROM usage_ledger u WHERE ${where}),
            r AS (SELECT ms, ROW_NUMBER() OVER (ORDER BY ms) AS rn, COUNT(*) OVER () AS n
                  FROM d WHERE ms IS NOT NULL)
       SELECT MAX(CASE WHEN rn = (n + 1) / 2 THEN ms END) AS median_ms FROM r`
    )
    .get(...stalledParams, ...params);

  const byFeature = db
    .prepare(
      `SELECT u.feature, u.quality, COUNT(*) AS n FROM usage_ledger u WHERE ${where}
       GROUP BY u.feature, u.quality`
    )
    .all(...params);

  const problemCodes = db
    .prepare(
      `SELECT ${PROBLEM_CODE_SQL} AS code, COUNT(*) AS n FROM usage_ledger u
       WHERE ${where} AND u.quality = 'observed' AND ${PROBLEM_SQL}
       GROUP BY 1 ORDER BY n DESC`
    )
    .all(...params);

  let dictations = { n: 0, spoken_ms: 0 };
  if (hasAnalytics) {
    dictations = db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN spoken_duration_ms > 0 THEN spoken_duration_ms ELSE 0 END) AS spoken_ms
         FROM analytics_events
         WHERE deleted_at IS NULL AND local_date >= ? AND local_date <= ?
           AND (account_id IS NULL OR account_id = ?)`
      )
      .get(startDate, endDate, visibleAccountId);
  }

  const daily = db
    .prepare(
      `WITH ${stalledCte},
       d AS (
         SELECT ${LOCAL_DAY_SQL} AS day, u.provider, COALESCE(u.connection_ref, '') AS ref,
                u.quality, u.transport, u.feature, u.audio_ms, u.app_outcome,
                ${DURATION_SQL} AS ms
         FROM usage_ledger u WHERE ${where}
       ),
       r AS (
         SELECT day, provider, ref, ms,
                ROW_NUMBER() OVER (PARTITION BY day, provider, ref ORDER BY ms) AS rn,
                COUNT(*) OVER (PARTITION BY day, provider, ref) AS n
         FROM d WHERE ms IS NOT NULL
       ),
       m AS (
         SELECT day, provider, ref, MAX(CASE WHEN rn = (n + 1) / 2 THEN ms END) AS median_ms
         FROM r GROUP BY day, provider, ref
       )
       SELECT d.day, d.provider, d.ref,
              SUM(d.quality = 'observed') AS requests,
              SUM(CASE WHEN d.quality = 'observed' AND d.transport = 'answered'
                        AND d.feature IN (${speechList}) THEN COALESCE(d.audio_ms, 0) ELSE 0 END)
                AS audio_ms,
              SUM(d.quality = 'observed' AND (d.transport IN ('failed', 'timeout')
                  OR d.app_outcome = 'rejected')) AS problems,
              SUM(d.quality = 'inferred') AS est_requests,
              SUM(CASE WHEN d.quality = 'inferred' AND d.feature IN (${speechList})
                       THEN COALESCE(d.audio_ms, 0) ELSE 0 END) AS est_audio_ms,
              MAX(m.median_ms) AS median_ms
       FROM d LEFT JOIN m ON m.day = d.day AND m.provider = d.provider AND m.ref = d.ref
       GROUP BY d.day, d.provider, d.ref
       ORDER BY d.day, d.provider, d.ref`
    )
    .all(...stalledParams, ...params);

  const connections = db
    .prepare(
      `WITH ${stalledCte},
       d AS (
         SELECT u.provider, COALESCE(u.connection_ref, '') AS ref, ${DURATION_SQL} AS ms,
                CASE WHEN (${DURATION_SQL}) IS NOT NULL THEN u.upload_ms END AS upload_ms,
                CASE WHEN (${DURATION_SQL}) IS NOT NULL THEN u.server_ms END AS server_ms
         FROM usage_ledger u WHERE ${where}
       ),
       r AS (
         SELECT provider, ref, ms,
                ROW_NUMBER() OVER (PARTITION BY provider, ref ORDER BY ms) AS rn,
                COUNT(*) OVER (PARTITION BY provider, ref) AS n
         FROM d WHERE ms IS NOT NULL
       ),
       p AS (
         SELECT provider, ref,
                MAX(CASE WHEN rn = (n + 1) / 2 THEN ms END) AS median_ms,
                MAX(CASE WHEN rn = (95 * n + 99) / 100 THEN ms END) AS p95_ms,
                MAX(ms) AS slowest_ms
         FROM r GROUP BY provider, ref
       ),
       ${medianCtes("upload_ms", "upload")},
       ${medianCtes("server_ms", "server")}
       SELECT u.provider, COALESCE(u.connection_ref, '') AS ref,
              SUM(u.quality = 'observed') AS requests,
              SUM(CASE WHEN u.quality = 'observed' AND u.transport = 'answered'
                        AND u.feature IN (${speechList}) THEN COALESCE(u.audio_ms, 0) ELSE 0 END)
                AS audio_ms,
              SUM(u.quality = 'observed' AND ${PROBLEM_SQL}) AS problems,
              SUM(u.quality = 'observed' AND u.transport = 'cancelled') AS cancelled,
              SUM(u.quality = 'observed' AND u.transport = 'unknown') AS unknown,
              SUM(u.quality = 'observed' AND u.attempt > 1) AS retries,
              SUM(u.quality = 'observed'
                  AND (u.input_tokens IS NOT NULL OR u.output_tokens IS NOT NULL)) AS with_tokens,
              SUM(CASE WHEN u.quality = 'observed' THEN u.input_tokens END) AS input_tokens,
              SUM(CASE WHEN u.quality = 'observed' THEN u.output_tokens END) AS output_tokens,
              SUM(CASE WHEN u.quality = 'observed' THEN u.cache_read_tokens END) AS cache_read_tokens,
              SUM(CASE WHEN u.quality = 'observed' THEN u.cache_write_tokens END) AS cache_write_tokens,
              SUM(CASE WHEN u.quality = 'observed' THEN u.reasoning_tokens END) AS reasoning_tokens,
              SUM(u.quality = 'inferred') AS est_requests,
              SUM(CASE WHEN u.quality = 'inferred' AND u.feature IN (${speechList})
                       THEN COALESCE(u.audio_ms, 0) ELSE 0 END) AS est_audio_ms,
              MAX(p.median_ms) AS median_ms, MAX(p.p95_ms) AS p95_ms, MAX(p.slowest_ms) AS slowest_ms,
              MAX(upload.median) AS upload_median_ms, MAX(server.median) AS server_median_ms
       FROM usage_ledger u
       LEFT JOIN p ON p.provider = u.provider AND p.ref = COALESCE(u.connection_ref, '')
       LEFT JOIN upload ON upload.provider = u.provider
        AND upload.ref = COALESCE(u.connection_ref, '')
       LEFT JOIN server ON server.provider = u.provider
        AND server.ref = COALESCE(u.connection_ref, '')
       WHERE ${where}
       GROUP BY u.provider, COALESCE(u.connection_ref, '')
       ORDER BY requests DESC, est_requests DESC`
    )
    // The stalled operations' CTE, the durations' CTE and the rows.
    .all(...stalledParams, ...params, ...params);

  // Stalled operations with a send in range: each one's total time from all
  // its sends in view, and per connection it used in range, its answered
  // sends left out of response times.
  const stalledRows = db
    .prepare(
      `WITH ${stalledCte},
       ops AS (
         SELECT s.operation_id, MIN(s.started_at_ms) AS first_ms, MAX(s.finished_at_ms) AS last_ms
         FROM usage_ledger s
         WHERE (s.account_id IS NULL OR s.account_id = ?) AND s.quality = 'observed'
           AND s.operation_id IN (SELECT operation_id FROM stalled)
         GROUP BY s.operation_id
       )
       SELECT u.operation_id, u.provider, COALESCE(u.connection_ref, '') AS ref,
              SUM(u.transport = 'answered' AND u.finished_at_ms IS NOT NULL
                  AND u.finished_at_ms >= u.started_at_ms) AS left_out,
              MAX(u.feature IN (${speechList})) AS speech,
              MAX(0, COALESCE(MAX(o.last_ms), MAX(o.first_ms)) - MAX(o.first_ms)) AS total_ms
       FROM usage_ledger u JOIN ops o ON o.operation_id = u.operation_id
       WHERE ${where} AND u.quality = 'observed'
       GROUP BY u.operation_id, u.provider, COALESCE(u.connection_ref, '')`
    )
    .all(...stalledParams, visibleAccountId, ...params);
  const stalledTotals = noStalls();
  const stalledByConnection = new Map();
  const countedOperations = new Map();
  for (const row of stalledRows) {
    const key = connectionKey(row.provider, row.ref || null);
    const connection = stalledByConnection.get(key) ?? noStalls();
    connection.operations += 1;
    connection.totalMs += int(row.total_ms);
    connection.leftOut += int(row.left_out);
    connection.speech += row.speech ? 1 : 0;
    stalledByConnection.set(key, connection);
    // An operation that used two connections counts once overall.
    const operation = countedOperations.get(row.operation_id) ?? {
      totalMs: int(row.total_ms),
      leftOut: 0,
      speech: false,
    };
    operation.leftOut += int(row.left_out);
    operation.speech ||= Boolean(row.speech);
    countedOperations.set(row.operation_id, operation);
  }
  for (const operation of countedOperations.values()) {
    stalledTotals.operations += 1;
    stalledTotals.totalMs += operation.totalMs;
    stalledTotals.leftOut += operation.leftOut;
    stalledTotals.speech += operation.speech ? 1 : 0;
  }

  const models = db
    .prepare(
      `SELECT u.provider, COALESCE(u.connection_ref, '') AS ref, u.model, COUNT(*) AS n
       FROM usage_ledger u WHERE ${where} AND u.model IS NOT NULL
       GROUP BY 1, 2, 3 ORDER BY n DESC`
    )
    .all(...params);

  const features = db
    .prepare(
      `SELECT u.provider, COALESCE(u.connection_ref, '') AS ref, u.feature, u.quality, COUNT(*) AS n
       FROM usage_ledger u WHERE ${where} GROUP BY 1, 2, 3, 4`
    )
    .all(...params);

  const connectionProblems = db
    .prepare(
      `SELECT u.provider, COALESCE(u.connection_ref, '') AS ref, ${PROBLEM_CODE_SQL} AS code,
              COUNT(*) AS n
       FROM usage_ledger u WHERE ${where} AND u.quality = 'observed' AND ${PROBLEM_SQL}
       GROUP BY 1, 2, 3 ORDER BY n DESC`
    )
    .all(...params);

  const busiest = db
    .prepare(
      `SELECT provider, ref, minute, n FROM (
         SELECT u.provider, COALESCE(u.connection_ref, '') AS ref,
                u.started_at_ms / 60000 AS minute, COUNT(*) AS n,
                ROW_NUMBER() OVER (
                  PARTITION BY u.provider, COALESCE(u.connection_ref, '')
                  ORDER BY COUNT(*) DESC, u.started_at_ms / 60000 DESC
                ) AS rk
         FROM usage_ledger u WHERE ${where} AND u.quality = 'observed'
         GROUP BY u.provider, COALESCE(u.connection_ref, ''), u.started_at_ms / 60000
       ) WHERE rk = 1`
    )
    .all(...params);

  const recentProblems = db
    .prepare(
      `SELECT u.started_at_ms, u.provider, u.connection_ref, u.model, u.feature,
              ${PROBLEM_CODE_SQL} AS code, u.http_status, u.transport, u.app_outcome,
              COALESCE(byId.id, byClient.id) AS transcription_id
       FROM usage_ledger u
       LEFT JOIN transcriptions byId
         ON byId.id = u.transcription_id AND byId.deleted_at IS NULL
        AND (byId.account_id IS NULL OR byId.account_id = ?)
       LEFT JOIN transcriptions byClient
         ON u.transcription_id IS NULL AND u.client_transcription_id IS NOT NULL
        AND byClient.client_transcription_id = u.client_transcription_id
        AND byClient.deleted_at IS NULL
        AND (byClient.account_id IS NULL OR byClient.account_id = ?)
       WHERE ${where} AND u.quality = 'observed' AND ${PROBLEM_SQL}
       ORDER BY u.started_at_ms DESC, u.id DESC LIMIT ${RECENT_PROBLEMS}`
    )
    .all(visibleAccountId, visibleAccountId, ...params);

  const observedSince = db
    .prepare(
      `SELECT MIN(u.started_at_ms) AS at FROM usage_ledger u
       WHERE ${scope} AND u.quality = 'observed'`
    )
    .get(visibleAccountId);

  const featureCounts = (rows, quality) =>
    Object.fromEntries(
      rows.filter((row) => row.quality === quality).map((row) => [row.feature, int(row.n)])
    );
  const tokenTotals = (row) => ({
    input: orNull(row.input_tokens),
    output: orNull(row.output_tokens),
    cacheRead: orNull(row.cache_read_tokens),
    cacheWrite: orNull(row.cache_write_tokens),
    reasoning: orNull(row.reasoning_tokens),
  });

  const connectionRows = connections.map((row) => {
    const key = connectionKey(row.provider, row.ref || null);
    const mine = (list) =>
      list.filter((item) => item.provider === row.provider && item.ref === row.ref);
    const featureRows = mine(features);
    const minute = mine(busiest)[0];
    return {
      key,
      provider: row.provider,
      connectionRef: row.ref || null,
      models: mine(models)
        .slice(0, 3)
        .map((item) => item.model),
      features: {
        observed: featureCounts(featureRows, "observed"),
        estimated: featureCounts(featureRows, "inferred"),
      },
      requests: int(row.requests),
      audioMs: int(row.audio_ms),
      problems: int(row.problems),
      problemsByCode: Object.fromEntries(mine(connectionProblems).map((p) => [p.code, int(p.n)])),
      cancelled: int(row.cancelled),
      unknown: int(row.unknown),
      retries: int(row.retries),
      requestsWithTokens: int(row.with_tokens),
      tokens: tokenTotals(row),
      medianMs: orNull(row.median_ms),
      p95Ms: orNull(row.p95_ms),
      slowestMs: orNull(row.slowest_ms),
      uploadMedianMs: orNull(row.upload_median_ms),
      serverMedianMs: orNull(row.server_median_ms),
      stalled: stalledByConnection.get(key) ?? noStalls(),
      busiestMinute: minute ? { at: minute.minute * 60000, requests: int(minute.n) } : null,
      estimated: { requests: int(row.est_requests), audioMs: int(row.est_audio_ms) },
    };
  });

  return {
    tiles: {
      dictations: int(dictations?.n),
      spokenMs: int(dictations?.spoken_ms),
      requests: int(totals.requests),
      modelRequests: int(totals.model_requests),
      speechRequests: int(totals.speech_requests),
      audioMs: int(totals.audio_ms),
      requestsByFeature: featureCounts(byFeature, "observed"),
      tokens: tokenTotals(totals),
      problems: int(totals.problems),
      problemsByCode: Object.fromEntries(problemCodes.map((p) => [p.code, int(p.n)])),
      cancelled: int(totals.cancelled),
      unknown: int(totals.unknown),
      medianMs: orNull(overallMedian?.median_ms),
      stalled: stalledTotals,
    },
    estimated: {
      requests: int(totals.est_requests),
      modelRequests: int(totals.est_model_requests),
      speechRequests: int(totals.est_speech_requests),
      audioMs: int(totals.est_audio_ms),
      requestsByFeature: featureCounts(byFeature, "inferred"),
    },
    daily: daily.map((row) => ({
      day: row.day,
      key: connectionKey(row.provider, row.ref || null),
      requests: int(row.requests),
      audioMs: int(row.audio_ms),
      problems: int(row.problems),
      medianMs: orNull(row.median_ms),
      estimated: { requests: int(row.est_requests), audioMs: int(row.est_audio_ms) },
    })),
    connections: connectionRows,
    recentProblems: recentProblems.map((row) => ({
      at: row.started_at_ms,
      key: connectionKey(row.provider, row.connection_ref),
      provider: row.provider,
      connectionRef: row.connection_ref ?? null,
      model: row.model ?? null,
      feature: row.feature,
      code: row.code,
      httpStatus: row.http_status ?? null,
      transport: row.transport,
      transcriptionId: Number.isInteger(row.transcription_id) ? row.transcription_id : null,
    })),
    coverage: {
      observed: int(totals.requests),
      inferred: int(totals.est_requests),
      requestsWithTokens: int(totals.with_tokens),
      modelRequestsWithTokens: int(totals.model_with_tokens),
      unknownDurations: int(totals.unknown_durations),
      observedSince: Number.isFinite(observedSince?.at) ? observedSince.at : null,
    },
  };
}

module.exports = {
  HWM_KEY,
  USAGE_MAX_AGE_DAYS,
  accountIdOfOwner,
  bumpCredentialGenerations,
  clearAllUsage,
  clearUsageInView,
  credentialGeneration,
  deleteAccountUsage,
  finishUsageRow,
  importHistoryBatch,
  initUsageLedgerSchema,
  insertUsageRow,
  ownerOfAccountId,
  pruneUsageInView,
  pruneUsageOlderThanCap,
  readState,
  readUsageSummary,
  settleUsageOperation,
};
