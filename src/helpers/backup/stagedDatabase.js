// Finishing the backup's database copy, in the backup worker (never main): the calendar sign-in
// tokens are deleted and their bytes purged, recordings that couldn't be copied lose their audio
// flag, and the copy is checked and described for the manifest. `Database` is better-sqlite3's
// constructor (the worker gets it from the app's own node_modules).

// Tables whose rows are credentials. Calendar and connector logins aren't part of a backup:
// they're reconnected after a restore.
const TOKEN_TABLES = ["google_calendar_tokens", "microsoft_calendar_tokens"];

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

/** Delete the token rows and purge their bytes from the file (secure_delete, then VACUUM). */
function prepareStagedDatabase(Database, file) {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("journal_mode = DELETE");
    db.pragma("secure_delete = ON");
    let tokenRows = 0;
    for (const table of TOKEN_TABLES) {
      if (tableExists(db, table)) tokenRows += db.prepare(`DELETE FROM "${table}"`).run().changes;
    }
    db.exec("VACUUM");
    return { tokenRows };
  } finally {
    db.close();
  }
}

/**
 * Clear the audio flag of rows whose recordings didn't make it into the archive, check the copy,
 * and describe it: `{ userVersion, tables: { name: [columns] }, rowCounts: { name: n } }`.
 * Throws when `integrity_check` isn't "ok".
 */
function sealStagedDatabase(Database, file, { missingAudioIds = [] } = {}) {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("secure_delete = ON");
    if (missingAudioIds.length > 0) {
      const clear = db.prepare("UPDATE transcriptions SET has_audio = 0 WHERE id = ?");
      db.transaction((ids) => {
        for (const id of ids) clear.run(id);
      })(missingAudioIds);
    }
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") {
      throw Object.assign(
        new Error(`database copy failed integrity_check: ${String(integrity).slice(0, 200)}`),
        {
          code: "BACKUP_DATABASE_CORRUPT",
        }
      );
    }
    const userVersion = db.pragma("user_version", { simple: true });
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .pluck()
      .all();
    const tables = {};
    const rowCounts = {};
    for (const name of names) {
      tables[name] = db
        .prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid")
        .pluck()
        .all(name);
      rowCounts[name] = db
        .prepare(`SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}"`)
        .pluck()
        .get();
    }
    return { userVersion, tables, rowCounts };
  } finally {
    db.close();
  }
}

module.exports = { TOKEN_TABLES, prepareStagedDatabase, sealStagedDatabase };
