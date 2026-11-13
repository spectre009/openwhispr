// Insights › AI usage's collector (usageLedger.js) over an in-memory store
// with the table's semantics: a begin never overwrites, a finish only
// updates an observed row, a settle marks the operation's last answered send.
// For tests of the collector and its producers without a database.

const { createUsageLedger } = require("../../../src/helpers/usageLedger.js");

function memoryUsageStore() {
  const rows = new Map();
  const generations = new Map();
  let epoch = 0;
  return {
    rows,
    insertRow(row) {
      if (rows.has(row.attempt_id)) return 0;
      rows.set(row.attempt_id, { quality: "observed", ...row });
      return 1;
    },
    finishRow(attemptId, patch) {
      const row = rows.get(attemptId);
      if (!row || row.quality !== "observed") return 0;
      for (const [key, value] of Object.entries(patch)) {
        if (value !== null && value !== undefined) row[key] = value;
      }
      return 1;
    },
    settle(operationId, { appOutcome, code }) {
      const answered = [...rows.values()]
        .filter((row) => row.operation_id === operationId && row.transport === "answered")
        .sort((a, b) => b.attempt - a.attempt);
      if (!answered[0]) return 0;
      answered[0].app_outcome = appOutcome;
      if (appOutcome === "rejected" && code) answered[0].code = code;
      return 1;
    },
    credentialGeneration: (names) =>
      names.reduce((sum, name) => sum + (generations.get(name) ?? 0), 0),
    bumpCredentialGenerations: (names) => {
      for (const name of names) generations.set(name, (generations.get(name) ?? 0) + 1);
    },
    clearEpoch: () => epoch,
    clear() {
      rows.clear();
      epoch += 1;
    },
    clearAll() {
      const removed = rows.size;
      rows.clear();
      epoch += 1;
      return removed;
    },
    importHistoryBatch: () => ({ done: true, imported: 0 }),
    summary: () => ({ coverage: {} }),
  };
}

/** A collector over a fresh memory store: `{ ledger, store, list() }` (rows in begin order). */
function memoryUsageLedger({ owner = "account:acct-a", ...options } = {}) {
  const store = memoryUsageStore();
  const ledger = createUsageLedger({
    store,
    getOwner: () => owner,
    setTimer: () => null,
    clearTimer: () => {},
    ...options,
  });
  return { ledger, store, list: () => [...store.rows.values()] };
}

module.exports = { memoryUsageLedger, memoryUsageStore };
