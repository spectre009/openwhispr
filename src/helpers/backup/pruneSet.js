// Retention applied: deletes the backups planRetention chose, from one nightly set in one folder.
// Only archives in the publication inventory are considered, and each one is deleted only while
// it's still the file this install published: a regular file (not a link) with the recorded size
// and modification time, whose manifest names the recorded job. Anything else is left alone and
// reported. Never throws: a failure to prune is a warning, not a failed backup.

const fs = require("fs");
const path = require("path");
const { planRetention } = require("./retention");
const { sameFolder } = require("./schedule");
const { readArchiveManifest } = require("./verify");

function statOf(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

const sameFile = (stat, record) =>
  stat &&
  stat.isFile() &&
  !stat.isSymbolicLink() &&
  stat.size === record.size &&
  (record.mtimeMs === undefined || Math.abs(stat.mtimeMs - record.mtimeMs) < 2000);

/**
 * `policy`: { daily, weekly, monthly, capBytes|null }. Resolves
 * { pruned: [{ file, reason }], kept, warnings: [{ code, file? }] }.
 */
async function pruneSet({
  inventory,
  destination,
  setId,
  policy,
  justPublished,
  now = new Date(),
  readManifest = readArchiveManifest,
}) {
  const warnings = [];
  const pruned = [];
  let records;
  try {
    records = inventory
      .publications()
      .filter((p) => p.setId === setId && sameFolder(p.destination, destination));
  } catch {
    return { pruned, kept: 0, warnings: [{ code: "inventory-unreadable" }] };
  }

  const gone = [];
  const candidates = [];
  for (const r of records) {
    const stat = statOf(path.join(destination, r.file));
    if (!stat) gone.push(r.jobId);
    else if (sameFile(stat, r)) candidates.push(r);
    else warnings.push({ code: "changed-since-published", file: r.file });
  }

  const plan = planRetention({ records: candidates, policy, justPublished, now });
  for (const w of plan.warnings) warnings.push(w);

  const deleted = [];
  for (const p of plan.prune) {
    const record = candidates.find((r) => r.jobId === p.jobId);
    const file = path.join(destination, record.file);
    try {
      if (!sameFile(statOf(file), record)) {
        warnings.push({ code: "changed-since-published", file: record.file });
        continue;
      }
      const manifest = await readManifest(file);
      if (manifest.jobId !== record.jobId || manifest.setId !== setId) {
        warnings.push({ code: "not-ours", file: record.file });
        continue;
      }
      fs.unlinkSync(file);
      deleted.push(record.jobId);
      pruned.push({ file: record.file, reason: p.reason });
    } catch {
      warnings.push({ code: "delete-failed", file: record.file });
    }
  }

  try {
    inventory.forget([...gone, ...deleted]);
  } catch {
    warnings.push({ code: "inventory-unwritable" });
  }
  return { pruned, kept: plan.keep.length, warnings };
}

module.exports = { pruneSet };
