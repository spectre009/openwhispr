const test = require("node:test");
const assert = require("node:assert/strict");

// Loads DatabaseManager behind the shared electron stub first.
const { createDb } = require("./harness/db.js");
const { createDatabaseUsageStore, createUsageLedger } = require("../../src/helpers/usageLedger.js");
const { HWM_KEY, importHistoryBatch, readState } = require("../../src/helpers/usageLedgerStore.js");

// Insights › AI usage in History's database (`usage_ledger`): the summary's
// SQL over fixtures (dictations counted once whatever the retries, observed
// and estimated kept apart, the busiest minute from recorded rows only,
// History's visible-account rule, stalled operations left out of response
// times and counted, judged whole across the range's edge), the history
// estimate (idempotent, below its high-water mark, reused speech-to-text left
// out, per owner, never again after a clear), the timing columns added to an
// older table, and what clears it: Clear history, account deletion,
// retention and the row cap. Run under Electron's Node (ELECTRON_RUN_AS_NODE=1,
// REQUIRE_DB_TESTS=1); plain Node skips. Synthetic ids and numbers only.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MINUTE = 60 * 1000;

function setup(t, { owner = "account:acct-a" } = {}) {
  const db = createDb(t);
  if (!db) return null;
  db.setActiveAccountId(owner.startsWith("account:") ? owner.slice(8) : null);
  const clock = { now: Date.now(), owner };
  const logs = [];
  const log = (level) => (message, meta) => logs.push({ level, message, meta });
  const ledger = createUsageLedger({
    store: createDatabaseUsageStore(() => db),
    getOwner: () => clock.owner,
    now: () => clock.now,
    logger: { debug: log("debug"), info: log("info"), warn: log("warn") },
    setTimer: () => null,
    yieldTurn: async () => {},
  });
  return { db, clock, ledger, logs };
}

function transcription(db, { account = null, clientId = null, audioMs = null, provider = null }) {
  return db.db
    .prepare(
      `INSERT INTO transcriptions (text, account_id, client_transcription_id, audio_duration_ms, provider)
       VALUES ('synthetic', ?, ?, ?, ?)`
    )
    .run(account, clientId, audioMs, provider).lastInsertRowid;
}

function step(
  db,
  transcriptionId,
  { owner, seq, kind, provider = null, model = null, detail = null }
) {
  return db.db
    .prepare(
      `INSERT INTO transcription_steps
         (transcription_id, owner, seq, kind, outcome, provider, model, detail, trace_version)
       VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, 1)`
    )
    .run(transcriptionId, owner, seq, kind, provider, model, detail ? JSON.stringify(detail) : null)
    .lastInsertRowid;
}

function dictationCounter(db, { id, account, date, spokenMs, deleted = false }) {
  db.db
    .prepare(
      `INSERT INTO analytics_events
         (event_id, account_id, occurred_at, local_date, word_count, spoken_duration_ms, mode, deleted_at)
       VALUES (?, ?, ?, ?, 5, ?, 'byok', ?)`
    )
    .run(id, account, new Date().toISOString(), date, spokenMs, deleted ? "2026-01-01" : null);
}

const localDate = (ms) => {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

// One send at `at` that takes `ms`, ending as `finish`.
function send(env, spec, { at, ms = 500, finish }) {
  env.clock.now = at;
  const id = env.ledger.begin(spec);
  if (finish) {
    env.clock.now = at + ms;
    env.ledger.finish(id, finish);
  }
  return id;
}

const rows = (db) => db.db.prepare("SELECT * FROM usage_ledger ORDER BY id").all();

test("the table is created idempotently and records the history high-water mark once", (t) => {
  const env = setup(t);
  if (!env) return;
  const { db } = env;
  assert.equal(db.usageLedgerReady, true);
  const columns = db.db
    .prepare("SELECT name FROM pragma_table_info('usage_ledger')")
    .all()
    .map((row) => row.name);
  for (const column of [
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
  ]) {
    assert.ok(columns.includes(column), column);
  }
  // A fresh database has no steps: the estimate has nothing to import.
  assert.equal(readState(db.db, HWM_KEY), 0);
  const row = transcription(db, { account: "acct-a" });
  step(db, row, { owner: "account:acct-a", seq: 0, kind: "stt", provider: "openai" });
  db._initUsageLedger();
  assert.equal(readState(db.db, HWM_KEY), 0, "set once, before live capture began");
});

test("the summary counts dictations once, keeps observed and estimated apart, and reads only what's in view", async (t) => {
  const env = setup(t);
  if (!env) return;
  const { db, clock, ledger } = env;
  const now = clock.now;
  const today = localDate(now);

  // History from before this version: steps below the high-water mark.
  const old = transcription(db, { account: "acct-a", audioMs: 5000, provider: "azure-speech" });
  const oldCloud = transcription(db, { account: "acct-a", audioMs: 3000, provider: "openwhispr" });
  const B = transcription(db, { account: "acct-b", audioMs: 9000 });
  const sttStep = step(db, old, {
    owner: "account:acct-a",
    seq: 0,
    kind: "stt",
    provider: "azure-speech",
    model: "MAI-Transcribe-2",
  });
  step(db, old, { owner: "account:acct-a", seq: 1, kind: "glossary" });
  step(db, old, { owner: "account:acct-a", seq: 2, kind: "cleanup", provider: "copilot" });
  step(db, old, { owner: "account:acct-a", seq: 3, kind: "style", provider: "copilot" });
  step(db, oldCloud, { owner: "account:acct-a", seq: 0, kind: "stt", provider: "groq" });
  step(db, oldCloud, { owner: "account:acct-a", seq: 1, kind: "cleanup", provider: "copilot" });
  const reused = transcription(db, { account: "acct-a", audioMs: 4000 });
  step(db, reused, {
    owner: "account:acct-a",
    seq: 0,
    kind: "stt",
    provider: "azure-speech",
    detail: { reused: "stored" },
  });
  step(db, reused, { owner: "account:acct-a", seq: 1, kind: "stt", provider: "local-whisper" });
  step(db, B, { owner: "account:acct-b", seq: 0, kind: "stt", provider: "openai" });
  // The first launch with the record: the mark sits above every step so far.
  db.db.exec("DROP TABLE usage_ledger; DROP TABLE usage_ledger_state");
  db._initUsageLedger();
  const highWater = readState(db.db, HWM_KEY);
  assert.ok(highWater >= sttStep);
  // A step written after live capture began is live data's, never the estimate's.
  const fresh = transcription(db, { account: "acct-a", audioMs: 2000 });
  step(db, fresh, { owner: "account:acct-a", seq: 0, kind: "stt", provider: "azure-speech" });

  // Whole minutes, so sends a few seconds apart share theirs.
  const base = Math.floor((now - 2 * HOUR) / MINUTE) * MINUTE + 1000;
  const azure = {
    feature: "recognition",
    provider: "azure-speech",
    connectionRef: "provider:azure-speech",
    model: "MAI-Transcribe-2",
    audioMs: 6000,
  };
  // A dictation whose first send hit our deadline and whose retry answered.
  send(
    env,
    { ...azure, operationId: "dictation-0001", attempt: 1 },
    {
      at: base,
      ms: 1000,
      finish: { transport: "timeout", code: "PROVIDER_TIMEOUT" },
    }
  );
  send(
    env,
    { ...azure, operationId: "dictation-0001", attempt: 2 },
    {
      at: base + 2 * MINUTE,
      ms: 800,
      finish: { transport: "answered", httpStatus: 200 },
    }
  );
  // A dictation rate-limited twice before its third send answered.
  for (const attempt of [1, 2]) {
    send(
      env,
      { ...azure, operationId: "dictation-0002", attempt },
      {
        at: base + 5 * MINUTE + attempt * 1000,
        ms: 100,
        finish: { transport: "failed", httpStatus: 429, code: "PROVIDER_RATE_LIMITED" },
      }
    );
  }
  send(
    env,
    { ...azure, operationId: "dictation-0002", attempt: 3 },
    {
      at: base + 5 * MINUTE + 4000,
      ms: 1200,
      finish: { transport: "answered", httpStatus: 200 },
    }
  );
  // Cleanup on Copilot: accepted, and one our checks rejected (on a History row).
  const failedRow = transcription(db, { account: "acct-a" });
  const copilot = { feature: "cleanup", provider: "copilot", connectionRef: "copilot" };
  send(
    env,
    { ...copilot, operationId: "cleanup-0001" },
    {
      at: base + 30 * MINUTE,
      ms: 1500,
      finish: { transport: "answered", tokens: { input: 1000, output: 50, cacheRead: 400 } },
    }
  );
  ledger.settle("cleanup-0001", { appOutcome: "accepted" });
  send(
    env,
    { ...copilot, operationId: "cleanup-0002", correlation: { transcriptionId: failedRow } },
    { at: base + 30 * MINUTE + 5000, ms: 1700, finish: { transport: "answered" } }
  );
  ledger.settle("cleanup-0002", { appOutcome: "rejected", code: "CLEANUP_OUTPUT_INVALID" });
  // A Cloud dictation refused at sign-in, found again by its client id.
  transcription(db, { account: "acct-a", clientId: "client-0001-dddd" });
  send(
    env,
    {
      feature: "recognition",
      provider: "openwhispr",
      connectionRef: "cloud",
      correlation: { clientTranscriptionId: "client-0001-dddd" },
    },
    {
      at: base + 40 * MINUTE,
      ms: 300,
      finish: { transport: "failed", httpStatus: 401, code: "PROVIDER_AUTH_FAILED" },
    }
  );
  // A request the app never saw finish.
  send(env, { ...copilot, operationId: "cleanup-0003" }, { at: base + 50 * MINUTE });
  // Signed out (visible to everyone) and another account's (never in view).
  clock.owner = "signed-out";
  send(
    env,
    { feature: "chat", provider: "groq", connectionRef: "provider:groq" },
    {
      at: base + 60 * MINUTE,
      finish: { transport: "answered", tokens: { input: 10, output: 5 } },
    }
  );
  clock.owner = "account:acct-b";
  send(
    env,
    { ...azure, operationId: "dictation-b" },
    {
      at: base + 61 * MINUTE,
      finish: { transport: "failed", httpStatus: 429, code: "PROVIDER_RATE_LIMITED" },
    }
  );
  clock.owner = "account:acct-a";

  dictationCounter(db, { id: "event-1", account: "acct-a", date: today, spokenMs: 6000 });
  dictationCounter(db, { id: "event-2", account: "acct-a", date: today, spokenMs: 9000 });
  dictationCounter(db, { id: "event-3", account: "acct-b", date: today, spokenMs: 1000 });
  dictationCounter(db, { id: "event-4", account: null, date: today, spokenMs: 0 });
  dictationCounter(db, {
    id: "event-5",
    account: "acct-a",
    date: today,
    spokenMs: 4000,
    deleted: true,
  });

  clock.now = now;
  const summary = await ledger.summary({ range: 7 });

  // Speaking comes from dictations, never from speech-to-text sends.
  assert.equal(summary.tiles.dictations, 3, "acct-a's two and the unattributed one");
  assert.equal(summary.tiles.spokenMs, 15000);
  assert.equal(summary.tiles.speechRequests, 6, "every send, retries included");
  assert.equal(summary.tiles.audioMs, 12000, "audio of the answered sends only");
  assert.equal(summary.tiles.modelRequests, 4);
  assert.deepEqual(summary.tiles.problemsByCode, {
    PROVIDER_RATE_LIMITED: 2,
    PROVIDER_TIMEOUT: 1,
    CLEANUP_OUTPUT_INVALID: 1,
    PROVIDER_AUTH_FAILED: 1,
  });
  assert.equal(summary.tiles.problems, 5);
  assert.equal(summary.tiles.unknown, 1);
  assert.equal(summary.tiles.tokens.input, 1010);
  assert.equal(summary.tiles.tokens.cacheRead, 400);

  // The estimate: stt (with its audio), cleanup and style of `old`, Cloud's
  // stt (as Cloud) and cleanup of `oldCloud`; never reused or local speech,
  // glossary, another owner's, or a step after the mark.
  assert.equal(summary.estimated.requests, 5);
  assert.equal(summary.estimated.speechRequests, 2);
  assert.equal(summary.estimated.audioMs, 8000);
  assert.equal(summary.coverage.inferred, 5);
  assert.equal(summary.coverage.observed, 10);
  assert.equal(summary.coverage.unknownDurations, 1);

  const byKey = Object.fromEntries(summary.connections.map((row) => [row.key, row]));
  const speech = byKey["azure-speech|provider:azure-speech"];
  assert.equal(speech.requests, 5);
  assert.equal(speech.audioMs, 12000);
  assert.equal(speech.retries, 3);
  // dictation-0001 timed out once: a stalled operation, its answered 800 ms
  // send left out of response times (its usage still counts above).
  assert.equal(speech.medianMs, 1200);
  assert.equal(speech.p95Ms, 1200);
  assert.deepEqual(speech.stalled, {
    operations: 1,
    totalMs: 2 * MINUTE + 800,
    leftOut: 1,
    speech: 1,
  });
  assert.deepEqual(summary.tiles.stalled, speech.stalled);
  assert.deepEqual(speech.problemsByCode, { PROVIDER_RATE_LIMITED: 2, PROVIDER_TIMEOUT: 1 });
  assert.deepEqual(speech.estimated, { requests: 1, audioMs: 5000 });
  assert.deepEqual(speech.models, ["MAI-Transcribe-2"]);
  const cloud = byKey["openwhispr|cloud"];
  assert.deepEqual(cloud.estimated, { requests: 1, audioMs: 3000 }, "Cloud's stt, as Cloud");
  const copilotRow = byKey["copilot|copilot"];
  assert.equal(copilotRow.requests, 3);
  assert.equal(copilotRow.requestsWithTokens, 1);
  assert.deepEqual(copilotRow.features, {
    observed: { cleanup: 3 },
    estimated: { cleanup: 2, styles: 1 },
  });
  // The busiest minute is recorded traffic: the estimate's three rows share a
  // save time, the recorded two share a minute.
  assert.equal(copilotRow.busiestMinute.requests, 2);
  assert.equal(copilotRow.busiestMinute.at, Math.floor((base + 30 * MINUTE) / MINUTE) * MINUTE);
  assert.ok(byKey["groq|provider:groq"], "a signed-out row is visible");

  // Recent problems, newest first, with the History row when one is known.
  assert.deepEqual(
    summary.recentProblems.map((problem) => [problem.code, problem.transcriptionId]),
    [
      ["PROVIDER_AUTH_FAILED", summary.recentProblems[0].transcriptionId],
      ["CLEANUP_OUTPUT_INVALID", Number(failedRow)],
      ["PROVIDER_RATE_LIMITED", null],
      ["PROVIDER_RATE_LIMITED", null],
      ["PROVIDER_TIMEOUT", null],
    ]
  );
  assert.ok(Number.isInteger(summary.recentProblems[0].transcriptionId), "found by its client id");

  // Daily rows: today's (or yesterday's, near midnight) observed and estimated parts.
  const azureDays = summary.daily.filter((row) => row.key === speech.key);
  assert.equal(
    azureDays.reduce((sum, row) => sum + row.requests, 0),
    5
  );
  assert.equal(
    azureDays.reduce((sum, row) => sum + row.estimated.requests, 0),
    1
  );
  assert.ok(summary.range.days.includes(today));
  assert.deepEqual(summary.coverage.notCovered, [
    "proxiedSpeech",
    "streamingSpeech",
    "meetings",
    "localModels",
    "enterprise",
  ]);

  // The estimate is imported once: running it again adds nothing.
  const count = rows(db).length;
  await ledger.summary({ range: 30 });
  assert.equal(rows(db).length, count);
  assert.deepEqual(importHistoryBatch(db.db, "account:acct-a"), { done: true, imported: 0 });
});

test("Clear history clears the record in view and the estimate is never imported again", async (t) => {
  const env = setup(t);
  if (!env) return;
  const { db, clock, ledger } = env;
  // acct-a's steps on a row History won't clear for acct-a (another account's).
  const kept = transcription(db, { account: "acct-b" });
  step(db, kept, { owner: "account:acct-a", seq: 0, kind: "cleanup", provider: "openai" });
  db.db.exec("DROP TABLE usage_ledger; DROP TABLE usage_ledger_state");
  db._initUsageLedger();

  const at = clock.now - HOUR;
  send(env, { feature: "cleanup", provider: "openai" }, { at, finish: { transport: "answered" } });
  clock.owner = "signed-out";
  send(env, { feature: "chat", provider: "openai" }, { at, finish: { transport: "answered" } });
  clock.owner = "account:acct-b";
  send(env, { feature: "chat", provider: "openai" }, { at, finish: { transport: "answered" } });
  clock.owner = "account:acct-a";
  // In flight while History is cleared.
  clock.now = at;
  const late = ledger.begin({ feature: "translation", provider: "openai" });

  db.clearTranscriptions();
  assert.deepEqual(
    rows(db).map((row) => row.account_id),
    ["acct-b"],
    "acct-a's and the unattributed rows go; another account's stay"
  );
  assert.equal(ledger.finish(late, { transport: "answered", httpStatus: 200 }), false);
  assert.equal(rows(db).length, 1, "a late finish doesn't bring its row back");

  clock.now = Date.now();
  const summary = await ledger.summary({ range: 7 });
  assert.equal(summary.estimated.requests, 0, "acct-a's surviving step isn't imported");
  assert.equal(summary.coverage.observed, 0);
});

test("account deletion, retention and the row cap remove the right rows", async (t) => {
  const env = setup(t);
  if (!env) return;
  const { db, clock } = env;
  const now = clock.now;
  const make = (owner, at) => {
    clock.owner = owner;
    return send(
      env,
      { feature: "cleanup", provider: "anthropic" },
      {
        at,
        finish: { transport: "answered" },
      }
    );
  };
  const recentA = make("account:acct-a", now - 5 * DAY);
  const oldA = make("account:acct-a", now - 40 * DAY);
  const oldNull = make("signed-out", now - 40 * DAY);
  const oldB = make("account:acct-b", now - 40 * DAY);
  const ancientB = make("account:acct-b", now - 401 * DAY);
  const ids = () => rows(db).map((row) => row.attempt_id);

  // Retention: the rows in view older than the transcript retention, and the
  // cap on every row whoever owns it.
  db.deleteTranscriptionsExpiredBefore(30);
  assert.deepEqual(ids().sort(), [recentA, oldB].sort());
  assert.ok(!ids().includes(oldA) && !ids().includes(oldNull) && !ids().includes(ancientB));

  // Account deletion: that account's rows.
  db.deleteAccountData("acct-a");
  assert.deepEqual(ids(), [oldB]);
  assert.ok(readState(db.db, "backfill:account:acct-a") >= readState(db.db, HWM_KEY));

  // Reset app data: everything.
  env.ledger.noteSecretsChanged({ names: [], all: true });
  assert.deepEqual(rows(db), []);
});

test("nothing but numbers and ids reaches the table or the logs", (t) => {
  const env = setup(t);
  if (!env) return;
  const { db, ledger, logs } = env;
  const secret = "please send the quarterly report to Dana";
  const url = "https://my-endpoint.example.com/v1";
  const op = ledger.operation(
    {
      feature: "cleanup",
      provider: "custom",
      connectionRef: url,
      model: `${url}/models/x`,
      correlation: { turnRef: secret, clientTranscriptionId: secret },
    },
    { operationId: secret, feature: "cleanup", correlation: { conversationId: secret } }
  );
  const sent = op.begin({ model: secret });
  sent.finish({
    transport: "failed",
    httpStatus: 400,
    code: `Bad request: ${secret}`,
    model: url,
    tokens: { input: secret, output: 3 },
  });
  op.settle({ appOutcome: "rejected", code: secret });
  ledger.begin({ feature: "chat", provider: "openai", attemptId: secret, model: secret });
  const stored = JSON.stringify(rows(db));
  assert.ok(stored.length > 0);
  for (const needle of [secret, url, "example.com", "Dana"]) {
    assert.ok(!stored.includes(needle), `table: ${needle}`);
    assert.ok(!JSON.stringify(logs).includes(needle), `logs: ${needle}`);
  }
});

test("an older table gets the timing columns, idempotently, its rows kept", (t) => {
  const env = setup(t);
  if (!env) return;
  const { db } = env;
  // The table as the first version of the record created it.
  const at = env.clock.now - HOUR;
  db.db.exec(`
    DROP TABLE usage_ledger;
    CREATE TABLE usage_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL UNIQUE,
      operation_id TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, account_id TEXT,
      started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, feature TEXT NOT NULL,
      provider TEXT NOT NULL, connection_ref TEXT, credential_generation INTEGER, model TEXT,
      transport TEXT NOT NULL DEFAULT 'unknown', http_status INTEGER, code TEXT,
      app_outcome TEXT, audio_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
      quality TEXT NOT NULL DEFAULT 'observed', collector_version INTEGER NOT NULL,
      transcription_id INTEGER, client_transcription_id TEXT, conversation_id INTEGER,
      turn_ref TEXT, source_step_id INTEGER UNIQUE
    );
    INSERT INTO usage_ledger (attempt_id, operation_id, account_id, started_at_ms,
      finished_at_ms, feature, provider, transport, code, collector_version)
    VALUES ('attempt-old-0001', 'operation-old-01', 'acct-a', ${at}, ${at + 30_000}, 'recognition',
      'azure-speech', 'timeout', 'PROVIDER_TIMEOUT', 1);
  `);
  db._initUsageLedger();
  db._initUsageLedger();
  const columns = db.db
    .prepare("SELECT name FROM pragma_table_info('usage_ledger')")
    .all()
    .map((row) => row.name);
  for (const column of ["upload_ms", "headers_ms", "server_ms"]) {
    assert.equal(columns.filter((name) => name === column).length, 1, column);
  }
  const [old] = rows(db);
  assert.deepEqual(
    [old.attempt_id, old.transport, old.upload_ms, old.headers_ms, old.server_ms],
    ["attempt-old-0001", "timeout", null, null, null]
  );
  // A finish fills them in.
  const id = send(
    env,
    { feature: "recognition", provider: "openai" },
    {
      at: env.clock.now,
      ms: 900,
      finish: { transport: "answered", uploadMs: 120, headersMs: 880, serverMs: 640 },
    }
  );
  const fresh = rows(db).find((row) => row.attempt_id === id);
  assert.deepEqual([fresh.upload_ms, fresh.headers_ms, fresh.server_ms], [120, 880, 640]);
});

test("response times leave out every send of a stalled operation, judged whole and in view", async (t) => {
  const env = setup(t);
  if (!env) return;
  const { db, clock, ledger } = env;
  const now = clock.now;
  const window = ledger.rangeWindow(7, now);
  const azure = {
    feature: "recognition",
    provider: "azure-speech",
    connectionRef: "provider:azure-speech",
    model: "MAI-Transcribe-2",
    audioMs: 80_000,
  };
  const answered = (timing = {}) => ({ transport: "answered", httpStatus: 200, ...timing });

  // A: stalled just before the range began, replaced inside it, answered after 122 s.
  send(
    env,
    { ...azure, operationId: "op-stalled-edge", attempt: 1 },
    {
      at: window.startMs - 60_000,
      ms: 8_000,
      finish: { transport: "timeout", code: "STALLED" },
    }
  );
  send(
    env,
    { ...azure, operationId: "op-stalled-edge", attempt: 2 },
    {
      at: window.startMs + 30_000,
      ms: 122_000,
      finish: answered({ uploadMs: 90_000, headersMs: 121_000 }),
    }
  );
  // B: a healthy dictation, with its upload and the provider's own time.
  send(
    env,
    { ...azure, operationId: "op-healthy-0001" },
    {
      at: now - 3 * HOUR,
      ms: 900,
      finish: answered({ uploadMs: 150, headersMs: 880, serverMs: 600 }),
    }
  );
  // C: couldn't connect, then answered.
  send(
    env,
    { ...azure, operationId: "op-network-0001", attempt: 1 },
    {
      at: now - 2 * HOUR,
      ms: 300,
      finish: { transport: "failed", code: "PROVIDER_UNREACHABLE" },
    }
  );
  send(
    env,
    { ...azure, operationId: "op-network-0001", attempt: 2 },
    { at: now - 2 * HOUR + 1_000, ms: 4_000, finish: answered({ uploadMs: 3_000 }) }
  );
  // D: an older row's timeout (written before the stall watch) and its retry.
  send(
    env,
    { ...azure, operationId: "op-old-timeout", attempt: 1 },
    {
      at: now - HOUR,
      ms: 89_932,
      finish: { transport: "timeout", code: "PROVIDER_TIMEOUT" },
    }
  );
  db.db
    .prepare("UPDATE usage_ledger SET collector_version = 1 WHERE operation_id = 'op-old-timeout'")
    .run();
  send(
    env,
    { ...azure, operationId: "op-old-timeout", attempt: 2 },
    { at: now - HOUR + 121_000, ms: 1_100, finish: answered() }
  );
  // E: rate-limited, then answered: the provider answered, nothing stalled.
  send(
    env,
    { ...azure, operationId: "op-rate-limited", attempt: 1 },
    {
      at: now - 30 * MINUTE,
      ms: 100,
      finish: { transport: "failed", httpStatus: 429, code: "PROVIDER_RATE_LIMITED" },
    }
  );
  send(
    env,
    { ...azure, operationId: "op-rate-limited", attempt: 2 },
    {
      at: now - 30 * MINUTE + 1_200,
      ms: 1_300,
      finish: answered({ uploadMs: 200, serverMs: 1_000 }),
    }
  );
  // F: another account's stalled dictation, and G: an operation whose timed-out
  // send is another account's: neither is in acct-a's view.
  clock.owner = "account:acct-b";
  send(
    env,
    { ...azure, operationId: "op-other-account" },
    { at: now - 20 * MINUTE, ms: 8_000, finish: { transport: "timeout", code: "STALLED" } }
  );
  send(
    env,
    { ...azure, operationId: "op-split-account", attempt: 1 },
    { at: now - 10 * MINUTE, ms: 8_000, finish: { transport: "timeout", code: "STALLED" } }
  );
  clock.owner = "account:acct-a";
  send(
    env,
    { ...azure, operationId: "op-split-account", attempt: 2 },
    { at: now - 10 * MINUTE + 8_000, ms: 700, finish: answered({ uploadMs: 100 }) }
  );

  clock.now = now;
  const summary = await ledger.summary({ range: 7 });
  const speech = summary.connections.find(
    (row) => row.key === "azure-speech|provider:azure-speech"
  );

  // Response times: B (900), E (1300) and G's answer (700) only.
  assert.equal(speech.medianMs, 900);
  assert.equal(speech.slowestMs, 1_300, "never the stalled operation's 122 s");
  assert.equal(speech.p95Ms, 1_300);
  assert.equal(summary.tiles.medianMs, 900);
  assert.equal(speech.uploadMedianMs, 150, "uploads of the same sends: 100, 150, 200");
  assert.equal(speech.serverMedianMs, 600, "provider times where known: 600, 1000");
  // Usage still counts every send: audio of the answered ones, in range.
  assert.equal(speech.requests, 9);
  assert.equal(speech.audioMs, 6 * 80_000);

  // A (across the range's start), C and D; never F or G.
  const expected = {
    operations: 3,
    totalMs: 30_000 + 122_000 + 60_000 + (1_000 + 4_000) + (121_000 + 1_100),
    leftOut: 3,
    speech: 3,
  };
  assert.deepEqual(speech.stalled, expected);
  assert.deepEqual(summary.tiles.stalled, expected);
  // A's stalled send started before the range: its problem isn't this range's.
  assert.deepEqual(summary.tiles.problemsByCode, {
    PROVIDER_UNREACHABLE: 1,
    PROVIDER_TIMEOUT: 1,
    PROVIDER_RATE_LIMITED: 1,
  });

  // The daily chart's medians leave them out too.
  const days = summary.daily.filter((row) => row.key === speech.key && row.medianMs !== null);
  assert.ok(days.every((row) => row.medianMs <= 1_300));
});
