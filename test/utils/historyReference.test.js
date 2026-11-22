const test = require("node:test");
const assert = require("node:assert/strict");

const {
  formatHistoryReference,
  parseHistoryReference,
} = require("../../src/utils/historyReference.js");

// A dictation's visible reference, OW-<local History id>, and what a History
// search names exactly (shared by main's search and the view).

test("a reference is OW- and the local id, for positive integer ids only", () => {
  assert.equal(formatHistoryReference(7463), "OW-7463");
  assert.equal(formatHistoryReference(1), "OW-1");
  for (const id of [0, -3, 1.5, Number.NaN, "7463", null, undefined, 2 ** 60]) {
    assert.equal(formatHistoryReference(id), "", String(id));
  }
});

test("a search names a row exactly by OW-<id> or by a client id, nothing else", () => {
  assert.deepEqual(parseHistoryReference("OW-7463"), { kind: "local", id: 7463 });
  assert.deepEqual(parseHistoryReference("  ow-12 "), { kind: "local", id: 12 });
  assert.deepEqual(parseHistoryReference("0F8FAD5B-D9CB-469F-A165-70867728950E"), {
    kind: "client",
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  });
  for (const query of [
    "OW-0",
    "OW-",
    "OW-12a",
    "OW 12",
    "see OW-12",
    "7463",
    "0f8fad5b-d9cb-469f-a165",
    "",
    null,
    42,
  ]) {
    assert.equal(parseHistoryReference(query), null, String(query));
  }
});
