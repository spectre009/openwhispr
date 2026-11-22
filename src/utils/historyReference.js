// A dictation's visible reference: `OW-<local History row id>` (OW-7463), the
// short id a person can quote, copy and search. It is local to this History
// database; the dictation's client id (a UUID) stays the cross-device and
// diagnostic identity. Pure and dependency-free, so main (database.js, through
// require), the renderer and the tests share one rule.

const PREFIX = "OW-";
const LOCAL_REFERENCE = /^OW-([1-9]\d{0,15})$/i;
const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {number} id a local History row id
 * @returns {string} "OW-<id>", or "" for anything that isn't a positive integer
 */
export function formatHistoryReference(id) {
  return Number.isSafeInteger(id) && id > 0 ? `${PREFIX}${id}` : "";
}

/**
 * What a History search names exactly, if anything: a local reference
 * ("OW-7463", any case) or a dictation's client id (a UUID, lowercased).
 * Surrounding spaces are ignored; anything else is a text search.
 *
 * @param {unknown} query
 * @returns {{ kind: "local", id: number } | { kind: "client", id: string } | null}
 */
export function parseHistoryReference(query) {
  if (typeof query !== "string") return null;
  const value = query.trim();
  const local = LOCAL_REFERENCE.exec(value);
  if (local) {
    const id = Number(local[1]);
    return Number.isSafeInteger(id) ? { kind: "local", id } : null;
  }
  if (CLIENT_ID.test(value)) return { kind: "client", id: value.toLowerCase() };
  return null;
}
