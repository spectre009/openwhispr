// The app's view of the last restore (userData\restore-state.json, written by the restore
// session): the banner, Undo from the app, and the retention pause. Until the banner is
// dismissed the retention sweep doesn't run, so a restored backup isn't trimmed by this
// computer's retention settings before you've seen what they would delete.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { renameSyncRetrying } = require("./restoreJournal");

const STATE_FILE = "restore-state.json";

function readRestoreState(userData) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(userData, STATE_FILE), "utf8"));
    return state?.kind === "restore" ? state : null;
  } catch {
    return null;
  }
}

function isRetentionPausedByRestore(userData) {
  return Boolean(readRestoreState(userData)?.retentionPaused);
}

function dismissRestoreBanner(userData) {
  const state = readRestoreState(userData);
  if (!state) return false;
  const next = { ...state, retentionPaused: false, dismissed: true };
  const file = path.join(userData, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 1));
  renameSyncRetrying(fs, tmp, file);
  return true;
}

/** What this computer's retention would delete once the banner is dismissed. */
function retentionImpact({ db, audioDir, transcriptDays, sweepDays, now = Date.now() }) {
  let dictations = 0;
  let recordings = 0;
  if (transcriptDays > 0 && db) {
    try {
      dictations = db
        .prepare(
          "SELECT COUNT(*) AS n FROM transcriptions WHERE deleted_at IS NULL AND created_at < datetime('now', ?)"
        )
        .get(`-${transcriptDays} days`).n;
    } catch {
      dictations = 0;
    }
  }
  if (sweepDays > 0) {
    const cutoff = now - sweepDays * 86_400_000;
    try {
      for (const name of fs.readdirSync(audioDir)) {
        if (!name.endsWith(".webm")) continue;
        try {
          if (fs.statSync(path.join(audioDir, name)).mtimeMs < cutoff) recordings += 1;
        } catch {
          // Gone meanwhile.
        }
      }
    } catch {
      recordings = 0;
    }
  }
  return { dictations, recordings, transcriptDays, sweepDays };
}

/** Arguments that start this executable as an Undo restore session. */
function undoLaunchArgs({ argv = process.argv, defaultApp = process.defaultApp } = {}) {
  const appArg =
    defaultApp || /electron(\.exe)?$/i.test(argv[0] ?? "") ? [path.resolve(argv[1] ?? ".")] : [];
  return [
    ...appArg,
    "--restore-session",
    "--undo",
    "--job",
    `u${crypto.randomBytes(8).toString("hex")}`,
    "--wait-lock",
  ];
}

module.exports = {
  readRestoreState,
  isRetentionPausedByRestore,
  dismissRestoreBanner,
  retentionImpact,
  undoLaunchArgs,
};
