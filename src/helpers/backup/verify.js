// Checks a backup archive end to end: the hardened zip reader's structure checks, then the
// manifest (bounded read, schema), the member set (exactly the manifest's members, nothing more
// or less), and every member's size, CRC-32 and SHA-256. One verifier for the UI, the CLI and the
// worker's check of what it just wrote.

const crypto = require("crypto");
const { ZipReader, ZipError } = require("./zip64");
const { MANIFEST_NAME, MAX_MANIFEST_BYTES, ManifestError, parseManifest } = require("./manifest");

class VerifyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "VerifyError";
    this.code = code;
  }
}

function openArchive(filePath, limits) {
  try {
    return ZipReader.open(filePath, limits);
  } catch (error) {
    if (error instanceof ZipError)
      throw new VerifyError(`not a valid backup archive: ${error.message}`, "BACKUP_NOT_ZIP");
    throw new VerifyError(
      `can't read the file: ${error.code || error.message}`,
      "BACKUP_UNREADABLE"
    );
  }
}

async function readManifestFrom(reader) {
  return (await readManifestWithBytes(reader)).manifest;
}

/** The manifest and its exact bytes (restore binds what you confirmed to their SHA-256). */
async function readManifestWithBytes(reader) {
  const manifestEntry = reader.get(MANIFEST_NAME);
  if (!manifestEntry)
    throw new VerifyError("no manifest.json: not an OpenWhispr backup", "BACKUP_NO_MANIFEST");
  let bytes;
  try {
    bytes = await reader.read(manifestEntry, { maxBytes: MAX_MANIFEST_BYTES });
    return { bytes, manifest: parseManifest(bytes) };
  } catch (error) {
    if (error instanceof ManifestError)
      throw new VerifyError(`manifest: ${error.message}`, error.code);
    if (error instanceof ZipError)
      throw new VerifyError(`manifest: ${error.message}`, "BACKUP_MANIFEST_INVALID");
    throw error;
  }
}

/** The archive holds exactly the manifest's members (by exact name), plus the manifest itself. */
function checkMemberSet(reader, manifest) {
  const expected = new Map(manifest.members.map((m) => [m.path, m]));
  const extra = reader.entries
    .filter((e) => e.name !== MANIFEST_NAME && !expected.has(e.name))
    .map((e) => e.name);
  const missing = manifest.members.filter((m) => !reader.get(m.path)).map((m) => m.path);
  if (extra.length || missing.length) {
    const detail = [
      extra.length ? `${extra.length} not in the manifest (${extra.slice(0, 3).join(", ")})` : "",
      missing.length ? `${missing.length} missing (${missing.slice(0, 3).join(", ")})` : "",
    ]
      .filter(Boolean)
      .join("; ");
    throw new VerifyError(`archive and manifest differ: ${detail}`, "BACKUP_MEMBERS_MISMATCH");
  }
}

/**
 * Only the manifest, through the same structural checks (no member is hashed): what a listing
 * shows. Rejects with the VerifyError codes below. `withDigest` adds the SHA-256 of its bytes.
 */
async function readArchiveManifest(filePath, { limits, withDigest = false } = {}) {
  const reader = openArchive(filePath, limits);
  try {
    const { bytes, manifest } = await readManifestWithBytes(reader);
    if (!withDigest) return manifest;
    return { manifest, digest: crypto.createHash("sha256").update(bytes).digest("hex") };
  } finally {
    reader.close();
  }
}

/**
 * Verify the archive at `filePath`. Resolves `{ manifest, members, bytes }` (bytes = the members'
 * uncompressed total) or rejects with a VerifyError whose code is one of BACKUP_UNREADABLE,
 * BACKUP_NOT_ZIP, BACKUP_NO_MANIFEST, BACKUP_MANIFEST_INVALID, BACKUP_SCHEMA_UNSUPPORTED,
 * BACKUP_MEMBERS_MISMATCH, BACKUP_MEMBER_CORRUPT. `gate` is awaited between chunks (pause and
 * cancel: a gate that throws ends the check with that error). `onProgress({ done, total })`
 * reports bytes checked.
 */
async function verifyArchive(filePath, { gate, onProgress, limits } = {}) {
  const reader = openArchive(filePath, limits);
  try {
    const manifest = await readManifestFrom(reader);
    checkMemberSet(reader, manifest);

    const total = manifest.members.reduce((sum, m) => sum + m.bytes, 0);
    let done = 0;
    onProgress?.({ done, total });
    for (const member of manifest.members) {
      const entry = reader.get(member.path);
      if (entry.usize !== member.bytes) {
        throw new VerifyError(
          `${member.path}: ${entry.usize} bytes, manifest says ${member.bytes}`,
          "BACKUP_MEMBER_CORRUPT"
        );
      }
      const hash = crypto.createHash("sha256");
      try {
        await reader.stream(
          entry,
          (chunk) => {
            hash.update(chunk);
            done += chunk.length;
            onProgress?.({ done, total });
          },
          { gate }
        );
      } catch (error) {
        if (error instanceof ZipError)
          throw new VerifyError(`${member.path}: ${error.message}`, "BACKUP_MEMBER_CORRUPT");
        throw error;
      }
      if (hash.digest("hex") !== member.sha256) {
        throw new VerifyError(
          `${member.path}: SHA-256 doesn't match the manifest`,
          "BACKUP_MEMBER_CORRUPT"
        );
      }
    }
    return { manifest, members: manifest.members.length, bytes: total };
  } finally {
    reader.close();
  }
}

module.exports = {
  verifyArchive,
  readArchiveManifest,
  readManifestWithBytes,
  checkMemberSet,
  openArchive,
  VerifyError,
};
