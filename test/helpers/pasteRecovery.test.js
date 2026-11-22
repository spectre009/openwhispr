const test = require("node:test");
const assert = require("node:assert/strict");

const {
  correlationLogFields,
  createPasteRecoveryStore,
  newPasteAttemptId,
  retryTargetFrom,
  sanitizeCorrelation,
  settlePasteDelivery,
} = require("../../src/helpers/pasteRecovery");

// A paste's terminal outcome (the same for the paste IPC, selection replacement
// and a Retry) and main's short-lived Retry tokens.

test("only a read is pasted on the await-read path; every other verdict is unconfirmed", async () => {
  const settle = (outcome) =>
    settlePasteDelivery({ restoreComplete: Promise.resolve(), deliveryComplete: outcome });
  assert.deepEqual(
    await settle(
      Promise.resolve({ delivered: true, outcome: "read", readMs: 12, readerIs: "target" })
    ),
    { pasted: true, outcome: "read", readMs: 12, readerIs: "target" }
  );
  for (const outcome of [
    "read-other",
    "read-self",
    "not-read",
    "replaced",
    "no-verdict",
    "helper-failed",
  ]) {
    assert.deepEqual(await settle(Promise.resolve({ delivered: false, outcome })), {
      pasted: false,
      reason: "paste-unconfirmed",
      outcome,
    });
  }
  assert.deepEqual(await settle(Promise.reject(new Error("boom"))), {
    pasted: false,
    reason: "paste-unconfirmed",
    outcome: "no-verdict",
  });
  assert.deepEqual(await settle(Promise.resolve(undefined)), {
    pasted: false,
    reason: "paste-unconfirmed",
    outcome: "no-verdict",
  });
});

test("paths without a verdict keep their outcome: posted is pasted, a held-back paste keeps its reason", async () => {
  assert.deepEqual(await settlePasteDelivery(undefined), { pasted: true, outcome: "posted" });
  assert.deepEqual(await settlePasteDelivery({ restoreComplete: Promise.resolve() }), {
    pasted: true,
    outcome: "posted",
  });
  assert.deepEqual(await settlePasteDelivery({ pasted: false, reason: "modifiers-held" }), {
    pasted: false,
    reason: "modifiers-held",
    outcome: "modifiers-held",
  });
  assert.deepEqual(
    await settlePasteDelivery({
      pasted: false,
      reason: "paste-target-unavailable",
      detail: "gone",
    }),
    {
      pasted: false,
      reason: "paste-target-unavailable",
      detail: "gone",
      outcome: "paste-target-unavailable",
    }
  );
  assert.deepEqual(await settlePasteDelivery({ pasted: false }), {
    pasted: false,
    reason: null,
    outcome: "not-pasted",
  });
});

test("correlation keeps ids only, never text, and attempt ids are short and distinct", () => {
  assert.deepEqual(
    sanitizeCorrelation({
      historyId: 7463,
      clientTranscriptionId: " client ",
      runId: "run-1",
      text: "secret",
      extra: 1,
    }),
    { historyId: 7463, clientTranscriptionId: "client", runId: "run-1" }
  );
  assert.equal(sanitizeCorrelation({ historyId: -1, runId: 5 }), null);
  assert.equal(sanitizeCorrelation({ runId: "x".repeat(129) }), null);
  assert.equal(sanitizeCorrelation(null), null);
  assert.deepEqual(correlationLogFields({ pasteAttemptId: "a", historyId: null, runId: "r" }), {
    pasteAttemptId: "a",
    runId: "r",
  });
  const ids = new Set(Array.from({ length: 50 }, newPasteAttemptId));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}$/);
});

test("a Retry's window is the captured one, with its process from the capture or the first keystroke", () => {
  const winTarget = { id: "12ABCD", exeName: "Zed.exe", pid: 5150 };
  assert.deepEqual(retryTargetFrom({ targetWindow: "12ABCD", winTarget, focus: {} }), {
    window: "12ABCD",
    pid: 5150,
    exeName: "Zed.exe",
  });
  assert.deepEqual(
    retryTargetFrom({
      targetWindow: "12ABCD",
      winTarget: { id: "12ABCD", exeName: "Zed.exe" },
      focus: { foregroundIs: "target", foregroundPid: 4242 },
    }),
    { window: "12ABCD", pid: 4242, exeName: "Zed.exe" }
  );
  // The keystroke went elsewhere and the capture named no process: no Retry.
  assert.equal(
    retryTargetFrom({
      targetWindow: "12ABCD",
      winTarget: { id: "12ABCD" },
      focus: { foregroundIs: "other", foregroundPid: 99 },
    }),
    null
  );
  // No captured window (it was OpenWhispr's own, or none): never the window in front.
  assert.equal(retryTargetFrom({ targetWindow: null, winTarget, focus: {} }), null);
});

test("a token is the issuing window's, under its owner, once at a time, until it expires", () => {
  let now = 1000;
  const store = createPasteRecoveryStore({ now: () => now, ttlMs: 60000, max: 3 });
  const target = { window: "12ABCD", pid: 4242, exeName: "Zed.exe" };
  const { token, expiresAt } = store.create({
    senderId: 1,
    text: "final text ",
    options: { styledPaste: false },
    target,
    correlation: { pasteAttemptId: "a1b2c3d4" },
    owner: "account:a",
  });
  assert.equal(expiresAt, 61000);

  assert.deepEqual(store.take(token, { senderId: 2, owner: "account:a" }), { error: "sender" });
  const taken = store.take(token, { senderId: 1, owner: "account:a" });
  assert.equal(taken.entry.text, "final text ");
  assert.deepEqual(taken.entry.target, target);
  assert.ok(Object.isFrozen(taken.entry.target), "what the retry pastes can't change");
  assert.ok(Object.isFrozen(taken.entry.options));
  assert.deepEqual(store.take(token, { senderId: 1, owner: "account:a" }), { error: "busy" });
  store.release(token, { keep: true });
  assert.ok(store.take(token, { senderId: 1, owner: "account:a" }).entry);
  store.release(token, { keep: false });
  assert.deepEqual(store.take(token, { senderId: 1, owner: "account:a" }), { error: "unknown" });

  const second = store.create({ senderId: 1, text: "x", target, owner: "account:a" });
  assert.deepEqual(store.take(second.token, { senderId: 1, owner: "account:b" }), {
    error: "owner",
  });
  assert.deepEqual(store.take(second.token, { senderId: 1, owner: "account:a" }), {
    error: "unknown",
  });

  const third = store.create({ senderId: 1, text: "x", target, owner: null });
  now += 60000;
  assert.deepEqual(store.take(third.token, { senderId: 1, owner: null }), { error: "expired" });
  assert.deepEqual(store.take(undefined, { senderId: 1 }), { error: "unknown" });
});

test("a newer paste from a window drops that window's tokens, and the store stays small", () => {
  const store = createPasteRecoveryStore({ max: 2 });
  const target = { window: "1", pid: 1 };
  const a = store.create({ senderId: 1, text: "a", target });
  const b = store.create({ senderId: 2, text: "b", target });
  store.dropForSender(1);
  assert.deepEqual(store.take(a.token, { senderId: 1 }), { error: "unknown" });
  assert.ok(store.take(b.token, { senderId: 2 }).entry);
  store.create({ senderId: 3, text: "c", target });
  store.create({ senderId: 3, text: "d", target });
  assert.equal(store.size(), 2);
});
