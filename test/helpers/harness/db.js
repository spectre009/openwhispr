const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isNativeBindingUnavailable, skipOrFail } = require("./nativeBinding.js");
const { installElectronStub, setUserDataDir } = require("./electronStub.js");

installElectronStub();
const DatabaseManager = require("../../../src/helpers/database.js");

// Windows refuses to delete a file that is still open, and a virus scanner may
// hold one for a moment after it closes, so the removal retries briefly. A
// handle the test leaves open still fails it.
function removeUserDataDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Each test's open DatabaseManagers, oldest first.
const openedByTest = new WeakMap();

// A real DatabaseManager over a private tmpdir. Returns null when the caller
// must bail because skipOrFail marked the test skipped.
function createDb(t) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-sync-harness-"));
  setUserDataDir(userDataDir);

  // Probe first: a binding failure here is the loader's, not schema setup's.
  try {
    const BetterSqlite = require("better-sqlite3");
    const probe = new BetterSqlite(path.join(userDataDir, "probe.db"));
    probe.close();
    fs.rmSync(path.join(userDataDir, "probe.db"), { force: true });
  } catch (error) {
    removeUserDataDir(userDataDir);
    skipOrFail(t, error);
    return null;
  }

  let db;
  try {
    db = new DatabaseManager();
  } catch (error) {
    removeUserDataDir(userDataDir);
    skipOrFail(t, error);
    return null;
  }

  const opened = [db];
  openedByTest.set(t, opened);
  t.after(() => {
    for (const manager of [...opened].reverse()) {
      try {
        manager.db?.close();
      } catch {
        // an already-closed handle must not mask the test's own failure
      }
    }
    removeUserDataDir(userDataDir);
  });

  return db;
}

// The test's database opened again, as the app's next launch opens it. The
// harness closes it before removing the folder; a t.after the test adds itself
// would run too late, since node:test runs a test's after hooks in the order
// they were added, and Windows can't remove a folder holding an open database.
function reopenDb(t) {
  const opened = openedByTest.get(t);
  if (!opened) throw new Error("reopenDb(t) reopens the database of createDb(t): call it first");
  const manager = new DatabaseManager();
  opened.push(manager);
  return manager;
}

module.exports = { isNativeBindingUnavailable, skipOrFail, createDb, reopenDb };
