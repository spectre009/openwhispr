// What a restore takes from a backup and where it goes. Pure: no file system, no Electron.
// The restore session (restoreSession.js) and the CLI (src/cli/openwhispr-data.js) share it.

const { classifyLocalStorageKey, classifyEnvKey } = require("./settingsCatalog");

const RESTORABLE = ["history", "recordings", "settings", "keys"];

// Exit codes of `openwhispr-data restore` and the session's receipt. CONTINUE is internal: the
// apply process hands over to the finish process.
const EXIT = Object.freeze({
  OK: 0,
  FAILED: 1,
  RUNNING: 3,
  NO_SPACE: 4,
  INTERRUPTED: 5,
  REFUSED: 7,
  ROLLED_BACK: 8,
  CONTINUE: 10,
});

const MAX_LOCAL_VALUE = 256 * 1024;
const MAX_ENV_VALUE = 4096;
const COPILOT_LOGIN = "GITHUB_COPILOT_LOGIN";
// Session-class localStorage key: while set, SyncService.consent() allows no sync (restored
// History may be older than the cloud's copy). Undo removes it.
const SYNC_HOLD_KEY = "restoreSyncHold";
const UNDO_DAYS = 7;

const isSyncCursor = (name) => name === "lastSyncedAt" || name.startsWith("lastSyncedAt.");

/** What this archive can restore. Settings that weren't captured are absent, not empty. */
function availableCategories(manifest) {
  const c = manifest.categories;
  const settingsCaptured =
    c.settings &&
    manifest.members.some((m) => m.path === "settings/settings.json") &&
    !manifest.omissions.some(
      (o) => o.category === "settings" && o.reason === "settings-unavailable"
    );
  return {
    history: c.history,
    recordings: c.recordings,
    settings: Boolean(settingsCaptured),
    keys: c.keys,
  };
}

/**
 * The categories to restore: `include` (a list of names, or null for everything available).
 * Returns `{ categories }` or `{ error }` (a sentence for the user).
 */
function resolveCategories(manifest, include = null) {
  const available = availableCategories(manifest);
  if (include === null) {
    const categories = Object.fromEntries(RESTORABLE.map((c) => [c, Boolean(available[c])]));
    if (!RESTORABLE.some((c) => categories[c]))
      return { error: "this backup has nothing to restore" };
    return { categories };
  }
  const categories = Object.fromEntries(RESTORABLE.map((c) => [c, false]));
  for (const raw of include) {
    const name = String(raw).trim().toLowerCase();
    if (!name) continue;
    if (name === "logs") return { error: "logs aren't restored (open the backup to read them)" };
    if (!RESTORABLE.includes(name)) return { error: `unknown category "${name}"` };
    if (!available[name]) {
      return {
        error:
          name === "settings" && manifest.categories.settings
            ? "this backup's settings weren't captured, so they can't be restored"
            : `this backup has no ${name}`,
      };
    }
    categories[name] = true;
  }
  if (categories.recordings && !categories.history)
    return { error: "recordings are restored only together with history" };
  if (!RESTORABLE.some((c) => categories[c])) return { error: "nothing to restore" };
  return { categories };
}

/** Skills folders (Settings) and their state (History) travel only together. */
const skillsTravel = (categories) => Boolean(categories.history && categories.settings);

/**
 * Where an archive member is unpacked inside staging (relative, "/"-separated), or null when this
 * restore doesn't take it (it is still hashed).
 */
function unpackPathFor(memberPath, categories) {
  if (memberPath === "database/transcriptions.db")
    return categories.history ? "unpacked/transcriptions.db" : null;
  if (memberPath.startsWith("recordings/"))
    return categories.recordings ? `install/audio/${memberPath.slice("recordings/".length)}` : null;
  if (memberPath === "settings/settings.json")
    return categories.settings ? "unpacked/settings.json" : null;
  if (memberPath.startsWith("settings/skills/"))
    return skillsTravel(categories) ? `install/${memberPath.slice("settings/".length)}` : null;
  if (memberPath === "keys/keys.enc") return categories.keys ? "unpacked/keys.enc" : null;
  return null;
}

/**
 * The profile items a restore replaces, in order. `target` is relative to userData, `source`
 * relative to staging (null: the original is moved aside and nothing takes its place).
 */
function planItems({ categories, dbFileName, secretKeys, keyNames = [] }) {
  const items = [];
  const add = (target, source) => items.push({ target, source, state: "planned" });
  if (categories.history) {
    add(dbFileName, `install/${dbFileName}`);
    add(`${dbFileName}-wal`, null);
    add(`${dbFileName}-shm`, null);
    add("audio", "install/audio");
  }
  if (categories.settings || categories.keys) add(".env", "install/.env");
  if (skillsTravel(categories)) {
    add("skills", "install/skills");
    add("skill-versions", null);
  }
  if (categories.keys) {
    for (const name of secretKeys) {
      add(
        `secure-keys/${name}.enc`,
        keyNames.includes(name) ? `install/secure-keys/${name}.enc` : null
      );
    }
  }
  return items;
}

const validEnvValue = (v) =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_ENV_VALUE && !/[\r\n\0]/.test(v);

/**
 * The `.env` to install: the current one with every portable key replaced by the backup's
 * (`backupEnv` null: settings aren't restored, portable keys stay). Device, session, schedule
 * and secret keys stay. `copilotLogin`: undefined leaves it, null removes it, a string sets it
 * (it travels with the Copilot token in the keys bundle). Returns `{ env, dropped }`.
 */
function mergeEnv({ current = {}, backupEnv = null, secretKeys = [], copilotLogin }) {
  const env = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(current)) {
    if (backupEnv && classifyEnvKey(key, secretKeys) === "portable") continue;
    env[key] = value;
  }
  if (backupEnv) {
    for (const [key, value] of Object.entries(backupEnv)) {
      if (classifyEnvKey(key, secretKeys) === "portable" && validEnvValue(value)) env[key] = value;
      else dropped += 1;
    }
  }
  if (copilotLogin !== undefined) {
    delete env[COPILOT_LOGIN];
    if (validEnvValue(copilotLogin)) env[COPILOT_LOGIN] = copilotLogin;
  }
  return { env, dropped };
}

/** The same format the app writes (environment.js _writeEnvFile): `order` first, then the rest. */
function serializeEnv(env, order = []) {
  let text = "# OpenWhispr Environment Variables\n";
  const seen = new Set();
  const emit = (key) => {
    if (seen.has(key)) return;
    seen.add(key);
    const value = env[key];
    if (validEnvValue(value)) text += `${key}=${value}\n`;
  };
  for (const key of order) if (Object.hasOwn(env, key)) emit(key);
  for (const key of Object.keys(env).sort()) emit(key);
  return text;
}

/**
 * The localStorage changes: every current portable key is removed and the backup's set; when
 * History is replaced, the sync cursors go too and the sync hold is set. `save` lists every key
 * the change touches, so its current value can be recorded first (for rollback and Undo).
 */
function planLocalStorage({ currentNames = [], backupLocal = null, historyReplaced = false }) {
  const remove = new Set();
  const set = {};
  let dropped = 0;
  if (backupLocal) {
    for (const name of currentNames)
      if (classifyLocalStorageKey(name) === "portable") remove.add(name);
    for (const [key, value] of Object.entries(backupLocal)) {
      if (
        classifyLocalStorageKey(key) === "portable" &&
        typeof value === "string" &&
        value.length <= MAX_LOCAL_VALUE
      ) {
        set[key] = value;
        remove.delete(key);
      } else dropped += 1;
    }
  }
  if (historyReplaced) {
    for (const name of currentNames) if (isSyncCursor(name)) remove.add(name);
    set[SYNC_HOLD_KEY] = "1";
  }
  const save = [...new Set([...remove, ...Object.keys(set)])].sort();
  return { remove: [...remove].sort(), set, save, dropped };
}

/** Decrypted keys: only known secret names (and the Copilot login). Returns `{ values, dropped }`. */
function filterKeyValues(values, secretKeys) {
  const allowed = new Set([...secretKeys, COPILOT_LOGIN]);
  const out = {};
  let dropped = 0;
  for (const [name, value] of Object.entries(values ?? {})) {
    if (allowed.has(name) && typeof value === "string" && value.length > 0) out[name] = value;
    else dropped += 1;
  }
  return { values: out, dropped };
}

/**
 * A staged (already migrated) database against a blank one built by this build. Shapes:
 * `{ tables: { name: [columns] }, triggers: { name: sql }, views: {…}, indexes: {…} }` (SQL with
 * whitespace collapsed). `newer`: what this build doesn't know (made by a newer OpenWhispr);
 * `unexpected`: what this build has and the backup doesn't, or defines differently.
 */
function compareSchemas(staged, blank) {
  const newer = [];
  const unexpected = [];
  for (const [table, columns] of Object.entries(staged.tables)) {
    if (!Object.hasOwn(blank.tables, table)) {
      newer.push(`table ${table}`);
      continue;
    }
    for (const column of columns)
      if (!blank.tables[table].includes(column)) newer.push(`column ${table}.${column}`);
    for (const column of blank.tables[table])
      if (!columns.includes(column)) unexpected.push(`missing column ${table}.${column}`);
  }
  for (const table of Object.keys(blank.tables))
    if (!Object.hasOwn(staged.tables, table)) unexpected.push(`missing table ${table}`);
  for (const kind of ["triggers", "views", "indexes"]) {
    const label = kind.slice(0, -1).replace(/e$/, "");
    for (const [name, sql] of Object.entries(staged[kind] ?? {})) {
      if (!Object.hasOwn(blank[kind] ?? {}, name)) newer.push(`${label} ${name}`);
      else if (blank[kind][name] !== sql) unexpected.push(`different ${label} ${name}`);
    }
    for (const name of Object.keys(blank[kind] ?? {}))
      if (!Object.hasOwn(staged[kind] ?? {}, name)) unexpected.push(`missing ${label} ${name}`);
  }
  return { newer, unexpected };
}

module.exports = {
  RESTORABLE,
  EXIT,
  SYNC_HOLD_KEY,
  COPILOT_LOGIN,
  UNDO_DAYS,
  MAX_LOCAL_VALUE,
  MAX_ENV_VALUE,
  availableCategories,
  resolveCategories,
  skillsTravel,
  unpackPathFor,
  planItems,
  mergeEnv,
  serializeEnv,
  planLocalStorage,
  filterKeyValues,
  compareSchemas,
  isSyncCursor,
};
