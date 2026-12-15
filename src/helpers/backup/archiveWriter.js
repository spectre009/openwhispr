// Writes one backup archive from a plan main prepared. Runs in the backup worker (a utility
// process), so hashing and compression never hold up dictation; it's a plain async function so
// tests can run it directly. `gate` is awaited between chunks: it pauses (while a dictation
// records or processes) and aborts (by throwing) on cancel.
//
// Plan (paths are absolute; buffers are already prepared by main):
//   partialPath    where to write (created exclusively; main renames it once this resolves)
//   manifestFields { jobId, setId, createdAt, trigger, app, source, categories }
//   stagedDb       the snapshot copy, or null without History
//   recordings     [{ id, name, source }] the pinned recordings found in one directory listing
//   missingAudioIds pinned rows whose recording wasn't in that listing
//   settingsJson   Buffer, or null when the settings couldn't be read
//   skillsDir      userData\skills, or null
//   logs           [{ name, source }] candidate debug-*.log files
//   keysEnc        Buffer (already sealed), or null
//   keysCount      how many secrets keysEnc holds
//   omissions      what main already knows is missing
// Resolves { members, bytes, omissions, database, manifest }.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ZipWriter, memberNameProblem } = require("./zip64");
const { buildManifest, readmeText, MANIFEST_NAME, README_NAME } = require("./manifest");
const { prepareStagedDatabase, sealStagedDatabase } = require("./stagedDatabase");
const { verifyArchive } = require("./verify");
const { contentHash } = require("../skills/skillFormat");

const LOG_HEADER_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 64 * 1024 * 1024;
const FINDER_JUNK = ".DS_Store";
const noGate = async () => {};

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** True when a log's first line positively says dictated text was off for that file. */
function logHasNoText(firstLine) {
  const marker = "] [INFO] System Info ";
  const at = firstLine.indexOf(marker);
  if (at < 0) return false;
  try {
    const meta = JSON.parse(firstLine.slice(at + marker.length));
    return meta?.logging?.includeText === false;
  } catch {
    return false;
  }
}

function readFirstLine(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(LOG_HEADER_BYTES);
    const n = fs.readSync(fd, buf, 0, LOG_HEADER_BYTES, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/** A skill folder's files ({ path, data }), or null when it holds a link or can't be read. */
function readSkillFolder(root) {
  const files = [];
  const pending = [""];
  try {
    while (pending.length) {
      const rel = pending.pop();
      const dir = rel ? path.join(root, ...rel.split("/")) : root;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === FINDER_JUNK) continue;
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) return null;
        if (entry.isDirectory()) pending.push(relPath);
        else if (entry.isFile())
          files.push({ path: relPath, data: fs.readFileSync(path.join(dir, entry.name)) });
      }
    }
  } catch {
    return null;
  }
  return files;
}

function skillRows(Database, stagedDb) {
  if (!stagedDb) return new Map();
  const db = new Database(stagedDb, { readonly: true, fileMustExist: true });
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skills'")
      .get();
    if (!exists) return new Map();
    return new Map(
      db
        .prepare("SELECT name, content_hash FROM skills")
        .all()
        .map((r) => [r.name, r.content_hash])
    );
  } finally {
    db.close();
  }
}

async function writeBackupArchive(plan, { Database, gate = noGate, onProgress = () => {} } = {}) {
  const { manifestFields } = plan;
  const categories = { ...manifestFields.categories };
  const omissions = [...(plan.omissions ?? [])];
  const missingAudioIds = new Set(plan.missingAudioIds ?? []);
  const members = [];
  const writer = ZipWriter.create(plan.partialPath);
  let done = 0;
  const total =
    (plan.recordings ?? []).reduce((s, r) => s + (safeSize(r.source) ?? 0), 0) +
    (plan.stagedDb ? (safeSize(plan.stagedDb) ?? 0) : 0);
  const progress = (phase) => onProgress({ phase, done, total });

  const addBytes = (name, data, opts = {}) => {
    writer.addBytes(name, data, opts);
    members.push({
      path: name,
      bytes: data.length,
      sha256: sha256(data),
      mtimeMs: opts.mtimeMs ?? Date.now(),
    });
  };
  const addFile = async (name, source, { store, mtimeMs }) => {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    await writer.addFile(name, source, {
      store,
      mtimeMs,
      gate,
      onChunk: (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;
        done += chunk.length;
        progress("writing");
      },
    });
    members.push({ path: name, bytes, sha256: hash.digest("hex"), mtimeMs });
  };

  try {
    let database = null;
    if (plan.stagedDb) {
      progress("database");
      prepareStagedDatabase(Database, plan.stagedDb);
    }

    // Recordings, stored (WebM is already compressed), with their own dates.
    for (const rec of plan.recordings ?? []) {
      await gate();
      const name = `recordings/${rec.name}`;
      let before;
      try {
        before = fs.statSync(rec.source);
      } catch {
        missingAudioIds.add(rec.id);
        omissions.push({ category: "recordings", reason: "missing", path: name });
        continue;
      }
      if (memberNameProblem(name)) {
        missingAudioIds.add(rec.id);
        omissions.push({ category: "recordings", reason: "unsupported-name" });
        continue;
      }
      try {
        await addFile(name, rec.source, { store: true, mtimeMs: before.mtimeMs });
      } catch (error) {
        if (
          error?.code === "ENOENT" ||
          error?.code === "EACCES" ||
          error?.code === "EBUSY" ||
          error?.code === "EPERM"
        ) {
          // Couldn't open it: nothing was written for it.
          missingAudioIds.add(rec.id);
          omissions.push({ category: "recordings", reason: "unreadable", path: name });
          continue;
        }
        throw error;
      }
      let after = null;
      try {
        after = fs.statSync(rec.source);
      } catch {}
      if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        missingAudioIds.add(rec.id);
        omissions.push({ category: "recordings", reason: "changed-while-copied", path: name });
      }
    }
    for (const id of plan.missingAudioIds ?? []) {
      omissions.push({ category: "recordings", reason: "missing", path: `transcription ${id}` });
    }

    // The database, once every recording that didn't make it has lost its flag.
    if (plan.stagedDb) {
      await gate();
      progress("database");
      database = sealStagedDatabase(Database, plan.stagedDb, {
        missingAudioIds: [...missingAudioIds],
      });
      await addFile("database/transcriptions.db", plan.stagedDb, {
        store: false,
        mtimeMs: Date.now(),
      });
    }

    // Settings and skills.
    if (categories.settings) {
      if (plan.settingsJson) {
        addBytes("settings/settings.json", Buffer.from(plan.settingsJson));
      }
      if (plan.skillsDir && fs.existsSync(plan.skillsDir)) {
        const rows = skillRows(Database, plan.stagedDb);
        for (const entry of fs.readdirSync(plan.skillsDir, { withFileTypes: true })) {
          await gate();
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const files = readSkillFolder(path.join(plan.skillsDir, entry.name));
          const expected = rows.get(entry.name);
          if (!files || (expected && contentHash(files) !== expected)) {
            omissions.push({
              category: "settings",
              reason: files ? "skill-changed" : "skill-unreadable",
              path: `settings/skills/${entry.name}`,
            });
            continue;
          }
          const names = files.map((f) => `settings/skills/${entry.name}/${f.path}`);
          if (names.some((n) => memberNameProblem(n))) {
            omissions.push({
              category: "settings",
              reason: "unsupported-name",
              path: `settings/skills/${entry.name}`,
            });
            continue;
          }
          files.forEach((f, i) => addBytes(names[i], f.data));
        }
      }
    }

    // Logs: only files whose first line says dictated text was off.
    if (categories.logs) {
      for (const log of plan.logs ?? []) {
        await gate();
        if (!/^debug-[^/\\]+\.log$/.test(log.name) || log.name.endsWith("-text.log")) continue;
        try {
          if (!logHasNoText(readFirstLine(log.source))) continue;
          const stats = fs.statSync(log.source);
          if (stats.size > MAX_LOG_BYTES) {
            omissions.push({ category: "logs", reason: "too-large", path: `logs/${log.name}` });
            continue;
          }
          // Read once, up to its size now: the current log keeps growing.
          const fd = fs.openSync(log.source, "r");
          let data;
          try {
            data = Buffer.alloc(stats.size);
            const n = fs.readSync(fd, data, 0, stats.size, 0);
            data = data.subarray(0, n);
          } finally {
            fs.closeSync(fd);
          }
          addBytes(`logs/${log.name}`, data, { mtimeMs: stats.mtimeMs });
        } catch {
          omissions.push({ category: "logs", reason: "unreadable", path: `logs/${log.name}` });
        }
      }
    }

    if (categories.keys) {
      if (plan.keysEnc) addBytes("keys/keys.enc", Buffer.from(plan.keysEnc));
      else categories.keys = false;
    }

    addBytes(
      README_NAME,
      Buffer.from(
        readmeText({
          createdAt: manifestFields.createdAt,
          computer: manifestFields.source.computer,
          appVersion: manifestFields.app.version,
          categories,
        })
      )
    );
    const manifest = buildManifest({
      ...manifestFields,
      categories,
      database,
      keys: categories.keys ? { count: plan.keysCount } : null,
      omissions,
      members,
    });
    writer.addBytes(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest, null, 2)));
    const size = writer.close();

    progress("verifying");
    const verified = await verifyArchive(plan.partialPath, {
      gate,
      onProgress: ({ done: d, total: t }) => onProgress({ phase: "verifying", done: d, total: t }),
    });
    return {
      size,
      members: verified.members,
      bytes: verified.bytes,
      omissions,
      database,
      manifest,
    };
  } catch (error) {
    try {
      writer.abort();
    } catch {}
    throw error;
  }
}

function safeSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

module.exports = { writeBackupArchive, logHasNoText };
