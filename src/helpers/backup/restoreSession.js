// The restore session: what `openwhispr-data restore` starts (OpenWhispr.exe --restore-session),
// and what every launch runs first when a restore was interrupted. It holds the profile's
// single-instance lock for its whole run and never starts the normal app in the same process.
//
// A restore is two processes: apply (check and unpack, prepare the database, settings and keys
// in staging, replace under the journal, write localStorage) and finish (read everything back
// in a fresh process, then commit or roll back). Undo is the same in the other direction.
// Progress, the log and the receipt go to the folder the CLI chose (`--out`), so the CLI never
// guesses the profile's path. See plan "Stage 3" and restoreJournal.js.

const crypto = require("crypto");
const nodeFs = require("fs");
const path = require("path");
const plan = require("./restorePlan");
const { createJournalStore, undoItems, renameSyncRetrying } = require("./restoreJournal");
const { openBoundArchive, unpackMembers } = require("./restoreUnpack");

const { EXIT } = plan;
const DONE_PHASES = new Set(["finished", "rolled-back"]);
const RESTORE_PHASES = ["check", "database", "prepare", "replace", "settings", "verify"];
const UNDO_PHASES = ["replace", "settings", "verify"];
const SPACE_MARGIN = 256 * 1024 * 1024;
const MAX_SETTINGS_BYTES = 8 * 1024 * 1024;
const MAX_PASSPHRASE_BYTES = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

class RestoreFailure extends Error {
  constructor(message, code, exit = EXIT.FAILED) {
    super(message);
    this.name = "RestoreFailure";
    this.code = code;
    this.exit = exit;
  }
}

const refused = (message, code) => new RestoreFailure(message, code, EXIT.REFUSED);

// ── Small helpers ────────────────────────────────────────────────────────────

function writeJsonAtomic(fs, file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  // The CLI polls progress.json and receipt.json, so a read can briefly hold the target open.
  renameSyncRetrying(fs, tmp, file);
}

function readJson(fs, file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function stampFor(date, job) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_` +
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}_${job.slice(0, 8)}`
  );
}

/** Tables (columns as sets), triggers, views and indexes, SQL with whitespace collapsed. */
function readSchema(db) {
  const schema = { tables: {}, triggers: {}, views: {}, indexes: {} };
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    .all();
  const norm = (sql) =>
    String(sql ?? "")
      .replace(/\s+/g, " ")
      .trim();
  for (const row of rows) {
    if (row.type === "table") {
      schema.tables[row.name] = db
        .prepare(`PRAGMA table_xinfo("${row.name.replace(/"/g, '""')}")`)
        .all()
        .map((c) => c.name)
        .sort();
    } else if (row.type === "trigger") schema.triggers[row.name] = norm(row.sql);
    else if (row.type === "view") schema.views[row.name] = norm(row.sql);
    else if (row.type === "index") schema.indexes[row.name] = norm(row.sql);
  }
  return schema;
}

function createLog(fs, file, now) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return (level, message, meta) => {
    const line = `${now().toISOString()} ${level} ${message}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`;
    try {
      fs.appendFileSync(file, line);
    } catch {
      // The log must never stop a restore.
    }
  };
}

/** progress.json for the CLI: the phases, the current one's counters, and who is writing. */
function createProgress(fs, file, { kind, phases, now, minIntervalMs = 250 }) {
  const state = {
    pid: process.pid,
    kind,
    phases: phases.map((id) => ({ id, state: "pending" })),
    updatedAt: now().toISOString(),
  };
  const prior = readJson(fs, file);
  // The finish process continues the apply process's progress.
  if (prior?.kind === kind && Array.isArray(prior.phases)) state.phases = prior.phases;
  let last = 0;
  const flush = (force) => {
    const t = Date.now();
    if (!force && t - last < minIntervalMs) return;
    last = t;
    state.pid = process.pid;
    state.updatedAt = now().toISOString();
    try {
      writeJsonAtomic(fs, file, state);
    } catch {
      // Progress is best effort.
    }
  };
  const get = (id) => state.phases.find((p) => p.id === id);
  flush(true);
  return {
    start(id) {
      const p = get(id);
      if (p) Object.assign(p, { state: "running", startedAt: now().toISOString() });
      flush(true);
    },
    update(id, done, total, unit) {
      const p = get(id);
      if (p) Object.assign(p, { done, total, unit });
      flush(false);
    },
    finish(id, detail) {
      const p = get(id);
      if (p) Object.assign(p, { state: "done", endedAt: now().toISOString(), ...detail });
      flush(true);
    },
    fail(id) {
      const p = get(id);
      if (p && p.state === "running") p.state = "failed";
      flush(true);
    },
    handoff() {
      state.handoff = true;
      flush(true);
    },
    clearHandoff() {
      delete state.handoff;
      flush(true);
    },
  };
}

// ── The runner (no Electron: everything it touches is injected) ──────────────

/**
 * deps: fs, userData, dbFileName, secretKeys, persistedKeys, parseEnv(text), openStorage()
 * → { names(), values(keys), apply({ remove, set }), close() }, openDatabase(dbPath) → a
 * DatabaseManager ({ db, …Ready flags }), openSqlite(path, { readonly }), secretCrypto
 * ({ encrypt, decrypt, isAvailable }), openKeys(bytes, passphrase), freeBytes(dir), now(),
 * log(level, message, meta), progress (createProgress's).
 */
function createRestoreRunner(deps) {
  const fs = deps.fs ?? nodeFs;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const progress = deps.progress;
  const userData = deps.userData;
  const journalPath = path.join(userData, "restore-journal.json");
  const statePath = path.join(userData, "restore-state.json");
  const originalsRoot = path.join(userData, "restore-originals");
  const store = createJournalStore({ fs, journalPath, sleep: deps.sleep, retryMs: deps.retryMs });

  function readState() {
    return readJson(fs, statePath);
  }

  function pendingJournal() {
    const state = store.read();
    return state && !DONE_PHASES.has(state.phase) ? state : null;
  }

  // ── Settings (localStorage) ──

  async function withStorage(fn) {
    let storage;
    try {
      storage = await deps.openStorage();
    } catch (error) {
      throw new RestoreFailure(
        `couldn't open OpenWhispr's settings: ${error?.message ?? error}`,
        "RESTORE_SETTINGS_UNAVAILABLE"
      );
    }
    try {
      return await fn(storage);
    } finally {
      await storage.close();
    }
  }

  async function writeSettings(state, plannedLocal) {
    await withStorage(async (storage) => {
      const names = await storage.names();
      const lsPlan = plannedLocal(names);
      const current = lsPlan.save.length ? await storage.values(lsPlan.save) : {};
      state.localStorage = {
        saved: Object.fromEntries(lsPlan.save.map((k) => [k, current?.[k] ?? null])),
        set: lsPlan.set,
        remove: lsPlan.remove,
        dropped: lsPlan.dropped ?? 0,
        started: false,
      };
      store.write(state);
      state.localStorage.started = true;
      store.write(state);
      await storage.apply({ remove: lsPlan.remove, set: lsPlan.set });
    });
    state.phase = "settings-written";
    store.write(state);
  }

  async function restoreSavedSettings(saved) {
    const remove = Object.keys(saved).filter((k) => saved[k] === null);
    const set = Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== null));
    await withStorage((storage) => storage.apply({ remove, set }));
  }

  async function settingsMatch(state) {
    const ls = state.localStorage;
    if (!ls) return true;
    const keys = [...Object.keys(ls.set), ...ls.remove];
    if (keys.length === 0) return true;
    return withStorage(async (storage) => {
      const values = await storage.values(keys);
      for (const [k, v] of Object.entries(ls.set)) if (values?.[k] !== v) return false;
      for (const k of ls.remove)
        if (values?.[k] !== null && values?.[k] !== undefined) return false;
      return true;
    });
  }

  // ── Database ──

  function blankSchema(staging) {
    const dir = path.join(staging, "blank");
    fs.mkdirSync(dir, { recursive: true });
    const manager = deps.openDatabase(path.join(dir, deps.dbFileName));
    try {
      return readSchema(manager.db);
    } finally {
      manager.db.close();
    }
  }

  function managerProblems(manager) {
    const notReady = Object.entries(manager)
      .filter(([k, v]) => /Ready$/.test(k) && v === false)
      .map(([k]) => k);
    return notReady.length ? `parts didn't initialize (${notReady.join(", ")})` : null;
  }

  /** Checks and migrates the staged database; returns its dictation count. */
  function prepareDatabase(staging, categories) {
    const unpacked = path.join(staging, "unpacked", "transcriptions.db");
    const installed = path.join(staging, "install", deps.dbFileName);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.renameSync(unpacked, installed);

    const blank = blankSchema(staging);
    // Read-only first: a table or column this build doesn't know means a newer OpenWhispr.
    const ro = deps.openSqlite(installed, { readonly: true });
    let before;
    try {
      if (ro.pragma("integrity_check", { simple: true }) !== "ok")
        throw refused("the backup's database is damaged", "RESTORE_DB_DAMAGED");
      before = readSchema(ro);
    } finally {
      ro.close();
    }
    const early = plan.compareSchemas(before, blank).newer;
    if (early.length) {
      throw refused(
        `this backup was made by a newer OpenWhispr (${early.slice(0, 3).join(", ")}): update OpenWhispr first`,
        "RESTORE_NEWER_SCHEMA"
      );
    }

    let manager;
    try {
      manager = deps.openDatabase(installed);
    } catch (error) {
      throw refused(
        `this build couldn't update the backup's database: ${error?.message ?? error}`,
        "RESTORE_DB_MIGRATION"
      );
    }
    let count;
    try {
      const problem = managerProblems(manager);
      if (problem) throw refused(`the backup's database: ${problem}`, "RESTORE_DB_MIGRATION");
      const db = manager.db;
      if (db.pragma("integrity_check", { simple: true }) !== "ok")
        throw refused("the backup's database is damaged", "RESTORE_DB_DAMAGED");
      if (db.pragma("foreign_key_check").length > 0)
        throw refused("the backup's database has broken references", "RESTORE_DB_DAMAGED");
      const diff = plan.compareSchemas(readSchema(db), blank);
      if (diff.newer.length) {
        throw refused(
          `this backup was made by a newer OpenWhispr (${diff.newer.slice(0, 3).join(", ")}): update OpenWhispr first`,
          "RESTORE_NEWER_SCHEMA"
        );
      }
      if (diff.unexpected.length) {
        throw refused(
          `the backup's database doesn't look like OpenWhispr's (${diff.unexpected.slice(0, 3).join(", ")})`,
          "RESTORE_SCHEMA_UNEXPECTED"
        );
      }
      if (!categories.recordings) db.prepare("UPDATE transcriptions SET has_audio = 0").run();
      manager.enqueueAllVectorChanges();
      count = db.prepare("SELECT COUNT(*) AS n FROM transcriptions").get().n;
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.pragma("journal_mode = DELETE");
    } finally {
      manager.db.close();
    }
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${installed}${suffix}`, { force: true });
    return count;
  }

  function checkInstalledDatabase(expected) {
    const dbPath = path.join(userData, deps.dbFileName);
    if (!fs.existsSync(dbPath)) return expected === null ? null : "the database is missing";
    let manager;
    try {
      manager = deps.openDatabase(dbPath);
    } catch (error) {
      return `the database doesn't open: ${error?.message ?? error}`;
    }
    try {
      const problem = managerProblems(manager);
      if (problem) return problem;
      if (manager.db.pragma("quick_check", { simple: true }) !== "ok") return "quick_check failed";
      if (expected !== null) {
        const n = manager.db.prepare("SELECT COUNT(*) AS n FROM transcriptions").get().n;
        if (n !== expected) return `${n} dictations, expected ${expected}`;
      }
      return null;
    } finally {
      manager.db.close();
    }
  }

  // ── Settings and keys files ──

  function readSettingsJson(staging) {
    const file = path.join(staging, "unpacked", "settings.json");
    if (fs.statSync(file).size > MAX_SETTINGS_BYTES)
      throw refused("the backup's settings are too large", "RESTORE_SETTINGS_INVALID");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw refused("the backup's settings can't be read", "RESTORE_SETTINGS_INVALID");
    }
    const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (data?.schema !== "openwhispr-settings/v1" || !isMap(data.localStorage) || !isMap(data.env))
      throw refused("the backup's settings can't be read", "RESTORE_SETTINGS_INVALID");
    return { localStorage: data.localStorage, env: data.env };
  }

  function checkKeyStore() {
    if (!deps.secretCrypto.isAvailable())
      throw refused("this computer can't store keys securely", "RESTORE_KEYSTORE_UNAVAILABLE");
    // The key store must open what's already here: a store that read as empty would have made a
    // new master key, and anything restored with it would orphan the existing keys.
    const dir = path.join(userData, "secure-keys");
    const existing = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((n) => n.endsWith(".enc") && n !== "master-key-backup.enc")
      : [];
    if (existing.length > 0) {
      try {
        deps.secretCrypto.decrypt(fs.readFileSync(path.join(dir, existing[0])));
      } catch {
        throw refused("this computer's key store can't be read", "RESTORE_KEYSTORE_UNREADABLE");
      }
    }
  }

  async function prepareKeys(staging, passphrase) {
    const bytes = fs.readFileSync(path.join(staging, "unpacked", "keys.enc"));
    let opened;
    try {
      opened = await deps.openKeys(bytes, passphrase);
    } catch (error) {
      throw refused(
        error?.code === "KEYS_WRONG_PASSPHRASE"
          ? "wrong passphrase for this backup's keys"
          : `the backup's keys can't be opened: ${error?.message ?? error}`,
        "RESTORE_KEYS"
      );
    }
    const { values, dropped } = plan.filterKeyValues(opened, deps.secretKeys);
    checkKeyStore();
    const dir = path.join(staging, "install", "secure-keys");
    fs.mkdirSync(dir, { recursive: true });
    const names = [];
    for (const [name, value] of Object.entries(values)) {
      if (name === plan.COPILOT_LOGIN) continue;
      fs.writeFileSync(path.join(dir, `${name}.enc`), deps.secretCrypto.encrypt(value), {
        flag: "wx",
      });
      names.push(name);
    }
    return { names, login: values[plan.COPILOT_LOGIN] ?? null, dropped };
  }

  function prepareEnv(staging, { backupEnv, copilotLogin }) {
    const envPath = path.join(userData, ".env");
    const current = fs.existsSync(envPath) ? deps.parseEnv(fs.readFileSync(envPath, "utf8")) : {};
    const merged = plan.mergeEnv({ current, backupEnv, secretKeys: deps.secretKeys, copilotLogin });
    const target = path.join(staging, "install", ".env");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, plan.serializeEnv(merged.env, deps.persistedKeys), { flag: "wx" });
    return merged.dropped;
  }

  // ── Rollback, finish, finalize ──

  async function rollback(state, reason) {
    log("warn", "Restore rolling back", { kind: state.kind, phase: state.phase, reason });
    state.phase = "rolling-back";
    state.reason = reason;
    store.write(state);
    if (state.localStorage?.started) {
      // Best effort: if the settings page can't be reached now, the files still go back.
      try {
        await restoreSavedSettings(state.localStorage.saved);
      } catch (error) {
        state.settingsNotRestored = true;
        log("error", "Restore couldn't put the previous settings back", { error: error?.message });
      }
    }
    await store.rollbackItems(state);
    if (state.kind === "restore") {
      fs.rmSync(state.roots.staging, { recursive: true, force: true });
      removeEmptyDir(path.dirname(state.roots.staging));
    }
    removeEmptyDir(state.roots.originals);
    state.phase = "rolled-back";
    store.write(state);
    archiveJournal(state);
  }

  function removeEmptyDir(dir) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      // Left for the prune.
    }
  }

  // A finished or rolled-back journal moves next to the data it describes (Undo needs it).
  function archiveJournal(state) {
    const dir =
      state.phase === "rolled-back"
        ? path.join(userData, "backups", "restore", state.id)
        : state.roots.originals; // a restore's originals, or an undo's undone folder
    fs.mkdirSync(dir, { recursive: true });
    const name = state.kind === "restore" ? "restore-journal.json" : "undo-journal.json";
    writeJsonAtomic(fs, path.join(dir, name), state);
    store.remove();
  }

  function finalize(state) {
    if (state.kind === "restore") {
      const restoredAt = state.committedAt ?? now().toISOString();
      writeJsonAtomic(fs, statePath, {
        kind: "restore",
        job: state.id,
        restoredAt,
        undoUntil: new Date(Date.parse(restoredAt) + plan.UNDO_DAYS * DAY_MS).toISOString(),
        from: state.archive,
        categories: state.categories,
        counts: state.counts,
        originals: state.roots.originals,
        retentionPaused: Boolean(state.categories.history),
        syncHold: Boolean(state.categories.history),
      });
      fs.rmSync(state.roots.staging, { recursive: true, force: true });
      removeEmptyDir(path.dirname(state.roots.staging));
    } else {
      fs.rmSync(statePath, { force: true });
      // The restore's own record moves along with what it restored.
      const restoreJournal = path.join(state.roots.staging, "restore-journal.json");
      if (fs.existsSync(restoreJournal))
        renameSyncRetrying(
          fs,
          restoreJournal,
          path.join(state.roots.originals, "restore-journal.json")
        );
      removeEmptyDir(state.roots.staging);
    }
    state.phase = "finished";
    store.write(state);
    archiveJournal(state);
    pruneOriginals();
  }

  /** Originals and undone generations older than the Undo window, except the one in use. */
  function pruneOriginals() {
    if (!fs.existsSync(originalsRoot)) return;
    const keep = readState()?.originals;
    const cutoff = now().getTime() - plan.UNDO_DAYS * DAY_MS;
    for (const name of fs.readdirSync(originalsRoot)) {
      const dir = path.join(originalsRoot, name);
      if (keep && path.resolve(dir) === path.resolve(keep)) continue;
      const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})_/.exec(name);
      if (!m) continue;
      const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
      if (at < cutoff) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          log("info", "Restore originals pruned", { name });
        } catch {
          // Tried again next time.
        }
      }
    }
  }

  /**
   * Continue whatever the journal says: roll back an unfinished replace, check and commit (or
   * roll back) written settings, finish a commit. Returns a result for the receipt.
   */
  async function resume() {
    const state = pendingJournal();
    if (!state) return null;
    const kind = state.kind;
    try {
      if (["prepared", "replacing", "replaced", "rolling-back"].includes(state.phase)) {
        await rollback(state, state.reason ?? "interrupted");
        return {
          code: EXIT.INTERRUPTED,
          outcome: "interrupted",
          kind,
          message: "the restore was interrupted, so this computer's data was put back",
        };
      }
      if (state.phase === "settings-written") {
        progress?.start("verify");
        const problems = [];
        if (!(await settingsMatch(state))) problems.push("the settings didn't stay written");
        const expected =
          kind === "restore" ? (state.categories.history ? state.counts.dictations : null) : null;
        const dbProblem = checkInstalledDatabase(expected);
        if (dbProblem) problems.push(dbProblem);
        if (problems.length) {
          progress?.fail("verify");
          await rollback(state, problems.join("; "));
          return {
            code: EXIT.ROLLED_BACK,
            outcome: "rolled-back",
            kind,
            message: `the restored data didn't pass its checks (${problems.join("; ")}), so this computer's data was put back`,
          };
        }
        state.phase = "committed";
        state.committedAt = now().toISOString();
        store.write(state);
        progress?.finish("verify");
      }
      if (state.phase === "committed") finalize(state);
      log("info", kind === "restore" ? "Restore finished" : "Undo finished", { job: state.id });
      return {
        code: EXIT.OK,
        outcome: kind === "restore" ? "restored" : "undone",
        kind,
        counts: state.counts,
        message: kind === "restore" ? "restored" : "the restore was undone",
      };
    } catch (error) {
      log("error", "Restore resume failed", { error: error?.message, code: error?.code });
      throw new RestoreFailure(
        `couldn't finish or undo the interrupted restore: ${error?.message ?? error}`,
        "RESTORE_RECOVERY_FAILED",
        EXIT.ROLLED_BACK
      );
    }
  }

  async function failAfterJournal(job, error) {
    const state = store.read();
    if (!state || state.id !== job || DONE_PHASES.has(state.phase)) return null;
    await rollback(state, error?.message ?? String(error));
    return state;
  }

  function checkSpace(bytes) {
    const free = deps.freeBytes(userData);
    if (Number.isFinite(free) && free < bytes + SPACE_MARGIN) {
      throw new RestoreFailure(
        `not enough free space: needs ${Math.ceil((bytes + SPACE_MARGIN) / 1e6)} MB, ${Math.floor(free / 1e6)} MB free`,
        "RESTORE_NO_SPACE",
        EXIT.NO_SPACE
      );
    }
  }

  function toResult(error, kind) {
    if (error instanceof RestoreFailure)
      return {
        code: error.exit,
        outcome: error.exit === EXIT.REFUSED ? "refused" : "failed",
        kind,
        message: error.message,
        errorCode: error.code,
      };
    if (error?.code === "ENOSPC")
      return {
        code: EXIT.NO_SPACE,
        outcome: "failed",
        kind,
        message: "the disk filled up",
        errorCode: "ENOSPC",
      };
    if (typeof error?.code === "string" && error.code.startsWith("BACKUP_"))
      return {
        code: EXIT.REFUSED,
        outcome: "refused",
        kind,
        message: error.message,
        errorCode: error.code,
      };
    return {
      code: EXIT.FAILED,
      outcome: "failed",
      kind,
      message: error?.message ?? String(error),
      errorCode: error?.code ?? "RESTORE_FAILED",
    };
  }

  // ── Restore ──

  async function apply({ job, zip, digest, include, passphrase }) {
    const earlier = await resume();
    if (earlier) log("info", "Finished an earlier restore first", { outcome: earlier.outcome });

    const staging = path.join(userData, "restore-staging", job);
    let reader = null;
    let phase = "check";
    try {
      progress.start("check");
      const opened = await openBoundArchive(zip, digest);
      reader = opened.reader;
      const manifest = opened.manifest;
      const resolved = plan.resolveCategories(manifest, include);
      if (resolved.error) throw refused(resolved.error, "RESTORE_CATEGORIES");
      const categories = resolved.categories;
      if (categories.keys && !passphrase)
        throw refused("this backup's keys need their passphrase", "RESTORE_KEYS");
      const taken = manifest.members.filter((m) => plan.unpackPathFor(m.path, categories));
      checkSpace(taken.reduce((sum, m) => sum + m.bytes, 0));
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      log("info", "Restore started", { job, categories, members: manifest.members.length });
      const unpacked = await unpackMembers({
        reader,
        manifest,
        stagingDir: staging,
        targetFor: (p) => plan.unpackPathFor(p, categories),
        onProgress: (p) => progress.update("check", p.doneBytes, p.totalBytes, "bytes"),
      });
      reader.close();
      reader = null;
      progress.finish("check", { files: unpacked.files, bytes: unpacked.bytes });

      const counts = {
        dictations: null,
        recordings: categories.recordings
          ? taken.filter((m) => m.path.startsWith("recordings/")).length
          : 0,
        keys: 0,
        settings: categories.settings,
        skills: plan.skillsTravel(categories),
      };
      phase = "database";
      progress.start("database");
      if (categories.history) counts.dictations = prepareDatabase(staging, categories);
      progress.finish("database", { dictations: counts.dictations });

      phase = "prepare";
      progress.start("prepare");
      const settings = categories.settings ? readSettingsJson(staging) : null;
      let keys = null;
      if (categories.keys) {
        keys = await prepareKeys(staging, passphrase);
        // Counted as the backup counts them: the Copilot login with its token is one more.
        counts.keys = keys.names.length + (keys.login ? 1 : 0);
      }
      let dropped = 0;
      if (categories.settings || categories.keys) {
        dropped += prepareEnv(staging, {
          backupEnv: settings ? settings.env : null,
          copilotLogin: keys ? keys.login : undefined,
        });
      }
      if (categories.history)
        fs.mkdirSync(path.join(staging, "install", "audio"), { recursive: true });
      if (plan.skillsTravel(categories))
        fs.mkdirSync(path.join(staging, "install", "skills"), { recursive: true });
      progress.finish("prepare");

      phase = "replace";
      const stamp = stampFor(now(), job);
      const items = plan.planItems({
        categories,
        dbFileName: deps.dbFileName,
        secretKeys: deps.secretKeys,
        keyNames: keys ? keys.names : [],
      });
      const state = {
        version: 1,
        kind: "restore",
        id: job,
        createdAt: now().toISOString(),
        digest,
        archive: {
          name: path.basename(zip),
          computer: manifest.source.computer,
          createdAt: manifest.createdAt,
          appVersion: manifest.app.version,
        },
        categories,
        counts,
        dropped,
        roots: { userData, staging, originals: path.join(originalsRoot, stamp) },
        items,
        localStorage: null,
        phase: "replacing",
      };
      store.write(state);
      progress.start("replace");
      let n = 0;
      await store.replaceItems(state, {
        onItem: () => progress.update("replace", ++n, items.length, "items"),
      });
      state.phase = "replaced";
      store.write(state);
      progress.finish("replace");

      phase = "settings";
      progress.start("settings");
      await writeSettings(state, (names) =>
        plan.planLocalStorage({
          currentNames: names,
          backupLocal: settings ? settings.localStorage : null,
          historyReplaced: categories.history,
        })
      );
      progress.finish("settings");
      log("info", "Restore applied; checking in a fresh process", { job });
      return { code: EXIT.CONTINUE, outcome: "continue", kind: "restore" };
    } catch (error) {
      try {
        reader?.close();
      } catch {}
      progress.fail(phase);
      log("error", "Restore failed", { phase, error: error?.message, code: error?.code });
      const rolledBack = await failAfterJournal(job, error);
      if (!rolledBack) {
        fs.rmSync(staging, { recursive: true, force: true });
        removeEmptyDir(path.dirname(staging));
      }
      const result = toResult(error, "restore");
      if (rolledBack && result.code === EXIT.FAILED) result.code = EXIT.ROLLED_BACK;
      if (rolledBack?.settingsNotRestored)
        result.message += " (the previous settings couldn't be put back)";
      return result;
    }
  }

  // ── Undo ──

  async function undo({ job }) {
    await resume();
    const restoreState = readState();
    if (!restoreState || restoreState.kind !== "restore")
      return {
        code: EXIT.REFUSED,
        outcome: "refused",
        kind: "undo",
        message: "there's no restore to undo",
      };
    if (Date.parse(restoreState.undoUntil) < now().getTime())
      return {
        code: EXIT.REFUSED,
        outcome: "refused",
        kind: "undo",
        message: "the restore is too old to undo",
      };
    const restoreJournal = readJson(fs, path.join(restoreState.originals, "restore-journal.json"));
    if (!restoreJournal || restoreJournal.kind !== "restore")
      return {
        code: EXIT.REFUSED,
        outcome: "refused",
        kind: "undo",
        message: "the restore's record is missing, so it can't be undone",
      };
    let phase = "replace";
    try {
      const items = undoItems(restoreJournal);
      log("info", "Undo started", { job, restoreJob: restoreJournal.id, items: items.length });
      const state = {
        version: 1,
        kind: "undo",
        id: job,
        createdAt: now().toISOString(),
        restoreJob: restoreJournal.id,
        counts: null,
        roots: {
          userData,
          staging: restoreState.originals,
          originals: `${restoreState.originals}-undone`,
        },
        items,
        localStorage: null,
        phase: "replacing",
      };
      store.write(state);
      progress.start("replace");
      let n = 0;
      await store.replaceItems(state, {
        onItem: () => progress.update("replace", ++n, items.length, "items"),
      });
      state.phase = "replaced";
      store.write(state);
      progress.finish("replace");
      phase = "settings";
      progress.start("settings");
      const saved = restoreJournal.localStorage?.saved ?? {};
      await writeSettings(state, () => ({
        remove: Object.keys(saved).filter((k) => saved[k] === null),
        set: Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== null)),
        save: Object.keys(saved),
      }));
      progress.finish("settings");
      return { code: EXIT.CONTINUE, outcome: "continue", kind: "undo" };
    } catch (error) {
      progress.fail(phase);
      log("error", "Undo failed", { phase, error: error?.message, code: error?.code });
      const rolledBack = await failAfterJournal(job, error);
      const result = toResult(error, "undo");
      if (rolledBack && result.code === EXIT.FAILED) result.code = EXIT.ROLLED_BACK;
      return result;
    }
  }

  return { apply, undo, resume, pendingJournal, readState, pruneOriginals };
}

// ── Arguments ────────────────────────────────────────────────────────────────

const JOB_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** `--restore-session` arguments, or null when this isn't a session launch. */
function parseSessionArgs(argv) {
  if (!argv.includes("--restore-session")) return null;
  const opts = { mode: "apply", include: null, keys: false, start: true };
  const rest = argv.slice(argv.indexOf("--restore-session") + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => rest[++i];
    if (a === "--undo") opts.mode = "undo";
    else if (a === "--resume") opts.mode = "resume";
    else if (a === "--status") opts.mode = "status";
    else if (a === "--job") opts.job = next();
    else if (a === "--out") opts.out = next();
    else if (a === "--manifest-sha256") opts.digest = next();
    else if (a === "--include")
      opts.include = String(next() ?? "")
        .split(",")
        .filter(Boolean);
    else if (a === "--keys") opts.keys = true;
    else if (a === "--no-start") opts.start = false;
    else if (a === "--wait-lock") opts.waitLock = true;
    else if (!a.startsWith("--")) opts.zip = a;
  }
  if (opts.job !== undefined && !JOB_PATTERN.test(opts.job)) opts.invalid = "bad --job";
  else if (opts.mode === "apply" && (!opts.zip || !opts.digest || !opts.job))
    opts.invalid = "a restore needs --job, --manifest-sha256 and the backup";
  else if (opts.mode === "undo" && !opts.job) opts.invalid = "an undo needs --job";
  return opts;
}

/** The passphrase from the CLI's pipe: bounded, read once, never echoed anywhere. */
function readPassphraseFromStdin(fs = nodeFs) {
  let bytes;
  try {
    bytes = fs.readFileSync(0);
  } catch {
    return null;
  }
  if (!bytes.length || bytes.length > MAX_PASSPHRASE_BYTES) return null;
  return bytes.toString("utf8");
}

const newJobId = () => `r${crypto.randomBytes(8).toString("hex")}`;

module.exports = {
  createRestoreRunner,
  createProgress,
  createLog,
  parseSessionArgs,
  readPassphraseFromStdin,
  readSchema,
  stampFor,
  newJobId,
  RestoreFailure,
  RESTORE_PHASES,
  UNDO_PHASES,
  DONE_PHASES,
};
