// Restore's one pass over a backup: the archive must be the one you confirmed (its manifest's
// SHA-256), hold exactly the manifest's members, and every member must match its size, CRC-32
// and SHA-256. The members this restore takes are written into staging as they're checked; the
// rest are only hashed. Nothing outside the staging folder is ever written.

const crypto = require("crypto");
const nodeFs = require("fs");
const path = require("path");
const { ZipError } = require("./zip64");
const { VerifyError, openArchive, readManifestWithBytes, checkMemberSet } = require("./verify");

/** Opens the archive and checks it is the one confirmed. Returns `{ reader, manifest }`. */
async function openBoundArchive(zipPath, digest, { limits } = {}) {
  const reader = openArchive(zipPath, limits);
  try {
    const { bytes, manifest } = await readManifestWithBytes(reader);
    const actual = crypto.createHash("sha256").update(bytes).digest("hex");
    if (typeof digest !== "string" || actual !== digest.toLowerCase())
      throw new VerifyError("the backup changed after you confirmed it", "BACKUP_CHANGED");
    checkMemberSet(reader, manifest);
    return { reader, manifest };
  } catch (error) {
    reader.close();
    throw error;
  }
}

function stagedFile(stagingDir, rel) {
  const dest = path.join(stagingDir, ...rel.split("/"));
  const back = path.relative(stagingDir, dest);
  if (!back || back.startsWith("..") || path.isAbsolute(back))
    throw new VerifyError(`refused to write outside staging: ${rel}`, "BACKUP_MANIFEST_INVALID");
  return dest;
}

/**
 * Check every member and write the taken ones. `targetFor(memberPath)` returns a staging-relative
 * path or null. Writes are exclusive (an existing file is never overwritten). Resolves
 * `{ files, bytes, extracted }`; rejects with a VerifyError (BACKUP_MEMBER_CORRUPT), or the
 * write's own error (ENOSPC and the like).
 */
async function unpackMembers({
  reader,
  manifest,
  targetFor,
  stagingDir,
  fs = nodeFs,
  gate,
  onProgress,
}) {
  const totalBytes = manifest.members.reduce((sum, m) => sum + m.bytes, 0);
  const totalFiles = manifest.members.length;
  let doneBytes = 0;
  let doneFiles = 0;
  let extracted = 0;
  onProgress?.({ doneBytes, totalBytes, doneFiles, totalFiles });
  for (const member of manifest.members) {
    const entry = reader.get(member.path);
    if (entry.usize !== member.bytes) {
      throw new VerifyError(
        `${member.path}: ${entry.usize} bytes, manifest says ${member.bytes}`,
        "BACKUP_MEMBER_CORRUPT"
      );
    }
    const rel = targetFor(member.path);
    const dest = rel ? stagedFile(stagingDir, rel) : null;
    let fd = null;
    if (dest) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fd = fs.openSync(dest, "wx");
    }
    const hash = crypto.createHash("sha256");
    try {
      await reader.stream(
        entry,
        (chunk) => {
          hash.update(chunk);
          if (fd !== null) {
            let off = 0;
            while (off < chunk.length) off += fs.writeSync(fd, chunk, off, chunk.length - off);
          }
          doneBytes += chunk.length;
          onProgress?.({ doneBytes, totalBytes, doneFiles, totalFiles });
        },
        { gate }
      );
    } catch (error) {
      if (error instanceof ZipError) {
        // The reader's message usually names the entry already.
        const message = error.message.startsWith(`${member.path}:`)
          ? error.message
          : `${member.path}: ${error.message}`;
        throw new VerifyError(message, "BACKUP_MEMBER_CORRUPT");
      }
      throw error;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
    if (hash.digest("hex") !== member.sha256) {
      throw new VerifyError(
        `${member.path}: SHA-256 doesn't match the manifest`,
        "BACKUP_MEMBER_CORRUPT"
      );
    }
    if (dest) {
      const seconds = member.mtimeMs / 1000;
      fs.utimesSync(dest, seconds, seconds);
      extracted += 1;
    }
    doneFiles += 1;
    onProgress?.({ doneBytes, totalBytes, doneFiles, totalFiles });
  }
  return { files: doneFiles, bytes: doneBytes, extracted };
}

module.exports = { openBoundArchive, unpackMembers };
