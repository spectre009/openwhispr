// A paste's terminal outcome, and the explicit Retry of one nobody read.
//
// A Windows await-read paste reports three milestones: the keystroke went out
// (`PASTE_POSTED`, when the clipboard manager's promise settles), the helper's
// verdict (`deliveryComplete`) and the clipboard's restoration
// (`restoreComplete`, which the clipboard queue waits on). Only a read counts
// as delivered, and even a read proves only that a process obtained the text,
// not that it was inserted. Anything else after the keystroke may have gone
// out (nothing read, another copy, no verdict, a helper that failed or was
// killed) is `paste-unconfirmed`: never pasted again by itself, since a queued
// first Ctrl+V landing after a second one would paste twice.
//
// Retry is the user's, from the dictation's card, and only through a token
// main keeps for a few minutes: bound to the window that asked, the final text
// and options as first pasted, the window the paste was meant for (its handle
// and process) and the History owner. The retry goes to that window only
// (`--strict-target`), never to whatever is in front, and never through
// nircmd or PowerShell.

const crypto = require("crypto");

const PASTE_UNCONFIRMED = "paste-unconfirmed";
const PASTE_TARGET_UNAVAILABLE = "paste-target-unavailable";
const PASTE_NOT_SENT = "paste-not-sent";

const RECOVERY_TTL_MS = 5 * 60 * 1000;
const MAX_RECOVERIES = 8;
const MAX_CORRELATION_CHARS = 128;

/** A short id for one paste attempt, to follow it through the logs. */
function newPasteAttemptId() {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * The correlation a renderer may send with a paste, cut to what logs may carry:
 * the local History row, the dictation's client id and its step-history run.
 * Never text. Unknown keys are dropped; null when nothing is left.
 */
function sanitizeCorrelation(input) {
  if (!input || typeof input !== "object") return null;
  const out = {};
  if (Number.isInteger(input.historyId) && input.historyId > 0) out.historyId = input.historyId;
  for (const key of ["clientTranscriptionId", "runId"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() && value.length <= MAX_CORRELATION_CHARS) {
      out[key] = value.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The fields a log line carries for a paste: the attempt and whatever correlates it. */
function correlationLogFields(correlation) {
  if (!correlation) return {};
  const fields = {};
  for (const key of ["pasteAttemptId", "retryOf", "historyId", "clientTranscriptionId", "runId"]) {
    if (correlation[key] != null) fields[key] = correlation[key];
  }
  return fields;
}

/**
 * The terminal outcome of whatever a clipboard paste returned, the same for
 * every caller (the paste IPC, selection replacement, a retry). A result that
 * says `pasted: false` keeps its reason. One with `deliveryComplete` (Windows
 * await-read) is pasted only when the helper saw the target read it; otherwise
 * it is `paste-unconfirmed`. Every other path is pasted, as it always was.
 */
async function settlePasteDelivery(pasteResult) {
  if (pasteResult?.pasted === false) {
    return {
      pasted: false,
      reason: pasteResult.reason ?? null,
      ...(pasteResult.detail ? { detail: pasteResult.detail } : {}),
      outcome: pasteResult.reason ?? "not-pasted",
    };
  }
  if (!pasteResult?.deliveryComplete) return { pasted: true, outcome: "posted" };
  let delivery = null;
  try {
    delivery = await pasteResult.deliveryComplete;
  } catch {
    delivery = null;
  }
  if (delivery?.delivered === true) {
    return {
      pasted: true,
      outcome: "read",
      ...(Number.isFinite(delivery.readMs) ? { readMs: delivery.readMs } : {}),
      ...(delivery.readerIs ? { readerIs: delivery.readerIs } : {}),
    };
  }
  return {
    pasted: false,
    reason: PASTE_UNCONFIRMED,
    outcome: delivery?.outcome ?? "no-verdict",
  };
}

/**
 * The window a retry may paste into: the captured handle and its process,
 * from the recording's target (`TARGET_PID`) or, failing that, from the first
 * attempt's FOCUS line when the keystroke went to that very window. Null when
 * the paste had no captured window or its process is unknown.
 */
function retryTargetFrom({ targetWindow, winTarget, focus }) {
  if (targetWindow == null) return null;
  const capturedPid = Number.isInteger(winTarget?.pid) && winTarget.pid > 0 ? winTarget.pid : null;
  const focusPid =
    focus?.foregroundIs === "target" && Number.isInteger(focus.foregroundPid)
      ? focus.foregroundPid
      : null;
  const pid = capturedPid ?? (focusPid && focusPid > 0 ? focusPid : null);
  if (!pid) return null;
  return {
    window: String(targetWindow),
    pid,
    exeName: typeof winTarget?.exeName === "string" ? winTarget.exeName : null,
  };
}

/**
 * Main's short-lived Retry tokens. `create` keeps a frozen copy of what the
 * first attempt pasted; `take` hands it back only to the window that asked,
 * before it expires, under the same owner, and only once at a time
 * (`release` makes it usable again after a retry that still wasn't read).
 * A newer paste from the same window drops that window's older tokens.
 */
function createPasteRecoveryStore({
  now = Date.now,
  ttlMs = RECOVERY_TTL_MS,
  max = MAX_RECOVERIES,
} = {}) {
  const entries = new Map();

  const prune = () => {
    const time = now();
    for (const [token, entry] of entries) {
      if (entry.expiresAt <= time) entries.delete(token);
    }
  };

  return {
    create({ senderId, text, options = {}, target, correlation = null, owner = null }) {
      prune();
      const token = crypto.randomUUID();
      // What the retry pastes can't change after the first attempt; only `busy` does.
      const entry = {
        senderId,
        text,
        options: Object.freeze({ ...options }),
        target: Object.freeze({ ...target }),
        correlation: Object.freeze({ ...(correlation || {}) }),
        owner,
        expiresAt: now() + ttlMs,
        busy: false,
      };
      entries.set(token, entry);
      while (entries.size > max) entries.delete(entries.keys().next().value);
      return { token, expiresAt: entry.expiresAt };
    },

    /** A newer paste from this window: its older recoveries are over. */
    dropForSender(senderId) {
      for (const [token, entry] of entries) {
        if (entry.senderId === senderId) entries.delete(token);
      }
    },

    /**
     * The token's paste, marked busy, or why not: `unknown` (never issued, used
     * up or dropped), `expired`, `sender` (another window), `owner` (another
     * account is signed in now) or `busy` (a retry is still running).
     */
    take(token, { senderId, owner = null } = {}) {
      if (typeof token !== "string") return { error: "unknown" };
      const entry = entries.get(token);
      if (!entry) return { error: "unknown" };
      if (entry.expiresAt <= now()) {
        entries.delete(token);
        return { error: "expired" };
      }
      if (entry.senderId !== senderId) return { error: "sender" };
      if (entry.owner !== owner) {
        entries.delete(token);
        return { error: "owner" };
      }
      if (entry.busy) return { error: "busy" };
      entry.busy = true;
      return { entry };
    },

    /** After a retry: kept for another try, or used up. */
    release(token, { keep }) {
      const entry = entries.get(token);
      if (!entry) return;
      if (keep && entry.expiresAt > now()) entry.busy = false;
      else entries.delete(token);
    },

    size: () => entries.size,
  };
}

module.exports = {
  PASTE_NOT_SENT,
  PASTE_TARGET_UNAVAILABLE,
  PASTE_UNCONFIRMED,
  RECOVERY_TTL_MS,
  correlationLogFields,
  createPasteRecoveryStore,
  newPasteAttemptId,
  retryTargetFrom,
  sanitizeCorrelation,
  settlePasteDelivery,
};
