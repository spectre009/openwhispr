// The backup archive's manifest (`manifest.json`, schema openwhispr-backup/v1): what the archive
// holds and how to check it. Built by the engine, validated by the verifier and (Stage 3) restore.
// An archive is untrusted input, so validation checks every field's type and bounds, and member
// paths against the allowlist below; anything else is refused.

const { memberNameProblem } = require("./zip64");

const SCHEMA = "openwhispr-backup/v1";
const MANIFEST_NAME = "manifest.json";
const README_NAME = "README.txt";
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_MEMBERS = 199_998; // the zip reader's 200,000 entries, minus manifest and README
const MAX_OMISSIONS = 10_000;

const CATEGORIES = ["history", "recordings", "settings", "logs", "keys"];
const TRIGGERS = ["manual", "cli", "scheduled"];

// Where each member may live, and the category it belongs to. README.txt is part of every archive.
const MEMBER_RULES = [
  { category: null, test: (p) => p === README_NAME },
  { category: "history", test: (p) => p === "database/transcriptions.db" },
  { category: "settings", test: (p) => p === "settings/settings.json" },
  { category: "settings", test: (p) => /^settings\/skills\/[^/]+\/.+/.test(p) },
  { category: "recordings", test: (p) => /^recordings\/[^/]+\.webm$/.test(p) },
  { category: "logs", test: (p) => /^logs\/debug-[^/]+\.log$/.test(p) },
  { category: "keys", test: (p) => p === "keys/keys.enc" },
];

class ManifestError extends Error {
  constructor(message, code = "BACKUP_MANIFEST_INVALID") {
    super(message);
    this.name = "ManifestError";
    this.code = code;
  }
}

/** The category a member path belongs to (null for README.txt), or undefined when not allowed. */
function memberCategory(path) {
  if (typeof path !== "string" || memberNameProblem(path)) return undefined;
  const rule = MEMBER_RULES.find((r) => r.test(path));
  return rule ? rule.category : undefined;
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isShortString = (v, max = 200) => typeof v === "string" && v.length > 0 && v.length <= max;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SET_PATTERN = /^(manual|[a-z0-9][a-z0-9-]{0,63})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SQL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function fail(message) {
  throw new ManifestError(message);
}

function only(obj, keys, where) {
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) fail(`${where}: unexpected field "${key}"`);
  }
}

function validateDatabase(db) {
  if (!isPlainObject(db)) fail("database: not an object");
  only(db, ["userVersion", "tables", "rowCounts"], "database");
  if (!isCount(db.userVersion)) fail("database.userVersion");
  if (!isPlainObject(db.tables) || !isPlainObject(db.rowCounts)) fail("database.tables/rowCounts");
  const tables = Object.entries(db.tables);
  if (tables.length === 0 || tables.length > 1000) fail("database.tables: count");
  for (const [table, columns] of tables) {
    if (!SQL_NAME.test(table)) fail(`database.tables: bad name "${table}"`);
    if (!Array.isArray(columns) || columns.length === 0 || columns.length > 2000)
      fail(`database.tables.${table}`);
    if (!columns.every((c) => typeof c === "string" && SQL_NAME.test(c)))
      fail(`database.tables.${table}: column`);
    if (new Set(columns).size !== columns.length)
      fail(`database.tables.${table}: duplicate column`);
  }
  for (const [table, count] of Object.entries(db.rowCounts)) {
    if (!Object.hasOwn(db.tables, table)) fail(`database.rowCounts: unknown table "${table}"`);
    if (!isCount(count)) fail(`database.rowCounts.${table}`);
  }
}

/**
 * Throws ManifestError unless `m` is a valid v1 manifest. A manifest of another schema throws
 * with code BACKUP_SCHEMA_UNSUPPORTED (made by a newer OpenWhispr, or not ours).
 */
function validateManifest(m) {
  if (!isPlainObject(m)) fail("not an object");
  if (m.schema !== SCHEMA) {
    throw new ManifestError(
      `unsupported schema: ${typeof m.schema === "string" ? m.schema.slice(0, 80) : "missing"}`,
      "BACKUP_SCHEMA_UNSUPPORTED"
    );
  }
  only(
    m,
    [
      "schema",
      "jobId",
      "setId",
      "createdAt",
      "trigger",
      "complete",
      "omissions",
      "app",
      "source",
      "wholeProfile",
      "categories",
      "database",
      "keys",
      "members",
    ],
    "manifest"
  );
  if (typeof m.jobId !== "string" || !ID_PATTERN.test(m.jobId)) fail("jobId");
  if (typeof m.setId !== "string" || !SET_PATTERN.test(m.setId)) fail("setId");
  if (
    typeof m.createdAt !== "string" ||
    Number.isNaN(Date.parse(m.createdAt)) ||
    m.createdAt.length > 40
  ) {
    fail("createdAt");
  }
  if (!TRIGGERS.includes(m.trigger)) fail("trigger");
  if (typeof m.complete !== "boolean") fail("complete");
  if (m.wholeProfile !== true) fail("wholeProfile");

  if (!Array.isArray(m.omissions) || m.omissions.length > MAX_OMISSIONS) fail("omissions");
  for (const o of m.omissions) {
    if (!isPlainObject(o)) fail("omissions: entry");
    only(o, ["category", "reason", "path"], "omissions");
    if (!CATEGORIES.includes(o.category)) fail("omissions.category");
    if (typeof o.reason !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(o.reason))
      fail("omissions.reason");
    if (o.path !== undefined && !isShortString(o.path, 300)) fail("omissions.path");
  }
  if (m.complete && m.omissions.length > 0) fail("complete with omissions");

  if (!isPlainObject(m.app)) fail("app");
  only(m.app, ["version", "commit", "channel"], "app");
  if (!isShortString(m.app.version, 40)) fail("app.version");
  if (
    m.app.commit !== null &&
    !(typeof m.app.commit === "string" && /^[0-9a-f]{7,64}$/.test(m.app.commit))
  ) {
    fail("app.commit");
  }
  if (!isShortString(m.app.channel, 40)) fail("app.channel");

  if (!isPlainObject(m.source)) fail("source");
  only(m.source, ["computer", "os"], "source");
  if (!isShortString(m.source.computer, 64) || !isShortString(m.source.os, 80)) fail("source");

  if (!isPlainObject(m.categories)) fail("categories");
  only(m.categories, CATEGORIES, "categories");
  for (const c of CATEGORIES) if (typeof m.categories[c] !== "boolean") fail(`categories.${c}`);
  if (m.categories.recordings && !m.categories.history)
    fail("categories: recordings without history");

  if (m.categories.history) validateDatabase(m.database);
  else if (m.database !== null) fail("database without history");

  if (m.categories.keys) {
    if (!isPlainObject(m.keys)) fail("keys");
    only(m.keys, ["count"], "keys");
    if (!isCount(m.keys.count) || m.keys.count === 0 || m.keys.count > 100) fail("keys.count");
  } else if (m.keys !== null) fail("keys without the keys category");

  if (!Array.isArray(m.members) || m.members.length === 0 || m.members.length > MAX_MEMBERS)
    fail("members");
  const seen = new Set();
  const present = new Set();
  for (const member of m.members) {
    if (!isPlainObject(member)) fail("members: entry");
    only(member, ["path", "bytes", "sha256", "mtimeMs"], "members");
    const category = memberCategory(member.path);
    if (category === undefined)
      fail(`members: path not allowed: ${String(member.path).slice(0, 300)}`);
    const key = member.path.normalize("NFC").toLowerCase();
    if (seen.has(key)) fail(`members: duplicate ${member.path}`);
    seen.add(key);
    if (category !== null) {
      if (!m.categories[category]) fail(`members: ${member.path} outside the archive's categories`);
      present.add(category);
    }
    if (!isCount(member.bytes)) fail(`members: ${member.path} bytes`);
    if (typeof member.sha256 !== "string" || !SHA256_PATTERN.test(member.sha256))
      fail(`members: ${member.path} sha256`);
    if (!Number.isFinite(member.mtimeMs) || member.mtimeMs < 0)
      fail(`members: ${member.path} mtimeMs`);
  }
  if (!seen.has(README_NAME.toLowerCase())) fail("members: README.txt missing");
  if (m.categories.history && !present.has("history"))
    fail("members: history without its database");
  if (m.categories.keys && !present.has("keys")) fail("members: keys without keys/keys.enc");
  return m;
}

/** A manifest object, validated. `members` must not include the manifest itself. */
function buildManifest(fields) {
  const m = {
    schema: SCHEMA,
    jobId: fields.jobId,
    setId: fields.setId ?? "manual",
    createdAt: fields.createdAt,
    trigger: fields.trigger,
    complete: (fields.omissions ?? []).length === 0,
    omissions: fields.omissions ?? [],
    app: fields.app,
    source: fields.source,
    wholeProfile: true,
    categories: fields.categories,
    database: fields.categories?.history ? fields.database : null,
    keys: fields.categories?.keys ? fields.keys : null,
    members: [...fields.members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
  return validateManifest(m);
}

/** Parse and validate manifest bytes (already bounded by the caller). */
function parseManifest(bytes) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new ManifestError("manifest too large");
  let m;
  try {
    m = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ManifestError("manifest is not JSON");
  }
  return validateManifest(m);
}

/** README.txt: what the archive is and how to restore or check it. Plain ASCII, CRLF. */
function readmeText({ createdAt, computer, appVersion, categories }) {
  const included = CATEGORIES.filter((c) => categories[c]).join(", ");
  return [
    "OpenWhispr backup",
    "",
    `Made ${createdAt} on ${computer} by OpenWhispr ${appVersion}.`,
    `Contains: ${included}.`,
    "",
    "To restore: open OpenWhispr, Settings > Data > Backups > Restore, and pick this file.",
    "To check it: openwhispr-data verify <this file>.",
    "",
    "Don't change the files inside: the backup is checked against manifest.json, and a",
    "changed, added or removed file makes it unusable for restore. keys/keys.enc (if present)",
    "is locked with the passphrase chosen when the backup was made.",
    "",
  ].join("\r\n");
}

/** `OpenWhispr-backup_<COMPUTER>_<yyyy-MM-dd>_<HHmmss>_<4 hex>.zip`, in local time. */
function archiveName({ computer, date, suffix }) {
  const safe =
    String(computer || "computer")
      .replace(/[^A-Za-z0-9-]/g, "-")
      .slice(0, 40) || "computer";
  const pad = (n) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  if (!/^[0-9a-f]{4}$/.test(suffix)) throw new Error("archiveName: suffix must be 4 hex digits");
  return `OpenWhispr-backup_${safe}_${day}_${time}_${suffix}.zip`;
}

const ARCHIVE_NAME_PATTERN =
  /^OpenWhispr-backup_[A-Za-z0-9-]{1,40}_\d{4}-\d{2}-\d{2}_\d{6}_[0-9a-f]{4}\.zip$/;

module.exports = {
  SCHEMA,
  MANIFEST_NAME,
  README_NAME,
  MAX_MANIFEST_BYTES,
  CATEGORIES,
  TRIGGERS,
  ManifestError,
  memberCategory,
  validateManifest,
  buildManifest,
  parseManifest,
  readmeText,
  archiveName,
  ARCHIVE_NAME_PATTERN,
};
