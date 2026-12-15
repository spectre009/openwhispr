// The backup's database copy, taken from main's own connection with SQLite's online backup:
// consistent at one moment, including anything committed but still in the WAL, while the app
// keeps working (the backup copies a batch of pages per turn of the event loop). The copy goes to
// private staging; the worker finishes it (stagedDatabase.js).

const fs = require("fs");
const path = require("path");

const STAGED_DB_NAME = "transcriptions.db";

/**
 * Copy `db` (main's better-sqlite3 connection) into `stagingDir`. Resolves `{ file, pinnedIds,
 * pages, durationMs }`: `pinnedIds` are the History rows whose recordings the backup will copy
 * (every row the copy says has audio), which the guard protects until the job ends.
 * `Database` is better-sqlite3's constructor, used to read the copy.
 */
async function snapshotDatabase(db, stagingDir, { Database, pagesPerStep = 256 } = {}) {
  fs.mkdirSync(stagingDir, { recursive: true });
  const file = path.join(stagingDir, STAGED_DB_NAME);
  const started = Date.now();
  let pages = 0;
  await db.backup(file, {
    progress({ totalPages }) {
      pages = totalPages;
      return pagesPerStep;
    },
  });
  const copy = new Database(file, { readonly: true, fileMustExist: true });
  let pinnedIds;
  try {
    const hasAudio = copy
      .prepare("SELECT 1 FROM pragma_table_info('transcriptions') WHERE name = 'has_audio'")
      .get();
    pinnedIds = new Set(
      hasAudio
        ? copy.prepare("SELECT id FROM transcriptions WHERE has_audio = 1").pluck().all()
        : []
    );
  } finally {
    copy.close();
  }
  return { file, pinnedIds, pages, durationMs: Date.now() - started };
}

module.exports = { snapshotDatabase, STAGED_DB_NAME };
