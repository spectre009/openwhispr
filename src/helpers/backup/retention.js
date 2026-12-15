// Which of a nightly set's backups to keep, without touching anything. The caller passes only the
// records of one set in one folder whose files still exist as recorded (the publication inventory
// is the authority, not file names or a set id found in a folder).
//
// Kept: the newest complete backup per day, ISO week and month, up to the policy's counts (the
// union of the three), like chat-archive. Protected, so neither the counts nor the size cap ever
// delete them: the backup just published, and the newest complete backup of each maximal set of
// categories (one that isn't a strict subset of another's), so changing which categories the
// schedule includes never deletes the last backup that had the ones dropped. A degraded backup (it
// left out something a retry could fix) is deleted once a newer complete one exists. A backup
// dated more than a day in the future is suspect: it's neither counted nor deleted.
//
// The size cap (bytes, optional) then removes the oldest unprotected kept backups until the set
// fits; when only protected ones are left over the cap, it warns instead.

const { FUTURE_TOLERANCE_MS } = require("./schedule");

const p2 = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const monthKey = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}`;

function isoWeekKey(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const y = t.getUTCFullYear();
  return `${y}-W${Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7)}`;
}

const categoryKey = (cats) => [...cats].sort().join(",");
const isStrictSubset = (a, b) => a.length < b.length && a.every((c) => b.includes(c));

/** Newest first; ties by job id, so the order never depends on the input's. */
const newestFirst = (a, b) => b.at - a.at || (a.jobId < b.jobId ? 1 : a.jobId > b.jobId ? -1 : 0);

/**
 * `records`: [{ jobId, file, size, snapshotAt, categories, degraded }].
 * `policy`: { daily, weekly, monthly, capBytes|null }. `justPublished`: the new backup's job id.
 * Returns { keep: [jobId], prune: [{ jobId, file, reason }], protected: [jobId], warnings: [] },
 * with reasons count, cap and degraded.
 */
function planRetention({ records, policy, justPublished, now = new Date() }) {
  const items = records.map((r) => ({ ...r, at: Date.parse(r.snapshotAt) })).sort(newestFirst);
  const suspect = new Set(
    items
      .filter((r) => !Number.isFinite(r.at) || r.at > now.getTime() + FUTURE_TOLERANCE_MS)
      .map((r) => r.jobId)
  );
  const usable = items.filter((r) => !suspect.has(r.jobId));
  const complete = usable.filter((r) => !r.degraded);

  const keep = new Set(suspect);
  for (const [limit, bucket] of [
    [policy.daily, dayKey],
    [policy.weekly, isoWeekKey],
    [policy.monthly, monthKey],
  ]) {
    const seen = new Set();
    for (const r of complete) {
      const b = bucket(new Date(r.at));
      if (seen.has(b)) continue;
      if (seen.size >= limit) break;
      seen.add(b);
      keep.add(r.jobId);
    }
  }

  const prot = new Set();
  if (justPublished && items.some((r) => r.jobId === justPublished)) prot.add(justPublished);
  const sets = [
    ...new Map(complete.map((r) => [categoryKey(r.categories), r.categories])).values(),
  ];
  for (const cats of sets) {
    if (sets.some((other) => isStrictSubset(cats, other))) continue;
    const newest = complete.find((r) => categoryKey(r.categories) === categoryKey(cats));
    if (newest) prot.add(newest.jobId);
  }
  for (const id of prot) keep.add(id);

  const prune = [];
  const newestCompleteAt = complete.length ? complete[0].at : null;
  for (const r of usable) {
    if (keep.has(r.jobId)) continue;
    if (r.degraded) {
      if (newestCompleteAt !== null && newestCompleteAt > r.at)
        prune.push({ jobId: r.jobId, file: r.file, reason: "degraded" });
      else keep.add(r.jobId);
      continue;
    }
    prune.push({ jobId: r.jobId, file: r.file, reason: "count" });
  }

  const warnings = [];
  if (policy.capBytes) {
    const kept = items.filter((r) => keep.has(r.jobId));
    let total = kept.reduce((sum, r) => sum + (r.size || 0), 0);
    const removable = kept
      .filter((r) => !prot.has(r.jobId) && !suspect.has(r.jobId))
      .sort((a, b) => -newestFirst(a, b));
    for (const r of removable) {
      if (total <= policy.capBytes) break;
      keep.delete(r.jobId);
      prune.push({ jobId: r.jobId, file: r.file, reason: "cap" });
      total -= r.size || 0;
    }
    if (total > policy.capBytes) warnings.push({ code: "over-cap", bytes: total });
  }

  return {
    keep: items.filter((r) => keep.has(r.jobId)).map((r) => r.jobId),
    prune,
    protected: [...prot],
    warnings,
  };
}

module.exports = { planRetention, isoWeekKey };
