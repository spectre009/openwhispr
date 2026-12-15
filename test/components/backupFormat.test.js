const test = require("node:test");
const assert = require("node:assert/strict");

// The Backups page's pure helpers (settings/backups/backupFormat.ts).

let format;
test.before(async () => {
  format = await import("../../src/components/settings/backups/backupFormat.ts");
});

const ALL = { history: true, settings: true, recordings: true, logs: true, keys: false };

test("Create backup is blocked for the right reason, in order", () => {
  const { startBlocker } = format;
  const base = { categories: ALL, destination: "E:\\B", passphrase: "", running: false };
  assert.equal(startBlocker(base), null);
  assert.equal(startBlocker({ ...base, running: true }), "running");
  const none = { history: false, settings: false, recordings: false, logs: false, keys: false };
  assert.equal(startBlocker({ ...base, categories: none, destination: null }), "nothingSelected");
  assert.equal(startBlocker({ ...base, destination: null }), "noDestination");
  const keys = { ...ALL, keys: true };
  assert.equal(
    startBlocker({ ...base, categories: keys, passphrase: "1234567" }),
    "passphraseTooShort"
  );
  assert.equal(startBlocker({ ...base, categories: keys, passphrase: "12345678" }), null);
  // Counted in characters, not UTF-16 units.
  assert.equal(
    startBlocker({ ...base, categories: keys, passphrase: "🔑🔑🔑🔑🔑🔑🔑" }),
    "passphraseTooShort"
  );
});

test("the same-drive warning compares drive letters, whatever their case", () => {
  const { sameDataDrive, driveOf } = format;
  assert.equal(sameDataDrive("c:\\Backups", "C:\\"), "C:");
  assert.equal(sameDataDrive("E:\\Backups", "C:\\"), null);
  assert.equal(sameDataDrive("\\\\nas\\share", "C:\\"), null);
  assert.equal(sameDataDrive(null, "C:\\"), null);
  assert.equal(driveOf("/home/me"), null);
});

test("an estimate needs every chosen category's size", () => {
  const { estimateBytes } = format;
  const sizes = { history: 10, settings: 1, recordings: 100, logs: 5, keys: null };
  assert.equal(estimateBytes(ALL, sizes), 116);
  assert.equal(estimateBytes({ ...ALL, keys: true }, sizes), null);
});

test("receipts: the last good one, archive names and omissions biggest first", () => {
  const { lastGoodReceipt, archiveFileName, archiveFolder, omissionEntries } = format;
  const receipts = [
    { id: "3", outcome: "busy" },
    { id: "2", outcome: "omissions" },
    { id: "1", outcome: "complete" },
  ];
  assert.equal(lastGoodReceipt(receipts).id, "2");
  assert.equal(lastGoodReceipt([{ id: "x", outcome: "failed" }]), null);
  assert.equal(archiveFileName("E:\\B\\a.zip"), "a.zip");
  assert.equal(archiveFolder("E:\\B\\a.zip"), "E:\\B");
  assert.deepEqual(omissionEntries({ "logs:too-large": 1, "recordings:missing": 3 }), [
    { category: "recordings", reason: "missing", count: 3 },
    { category: "logs", reason: "too-large", count: 1 },
  ]);
});
