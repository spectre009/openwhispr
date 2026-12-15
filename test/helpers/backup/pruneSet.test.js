const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { pruneSet } = require("../../../src/helpers/backup/pruneSet");
const { createInventory } = require("../../../src/helpers/backup/inventory");

const SET = "nightly-0123456789abcdef0123456789abcdef";
const ALL = ["history", "settings", "recordings", "logs"];

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-prune-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dest = path.join(root, "dest");
  fs.mkdirSync(dest);
  const inventory = createInventory({ root: path.join(root, "backups") });
  const manifests = new Map();
  const publish = (jobId, day, over = {}) => {
    const file = `OpenWhispr-backup_PC_2026-12-${String(day).padStart(2, "0")}_020000_${jobId.slice(-4)}.zip`;
    fs.writeFileSync(path.join(dest, file), Buffer.alloc(1000 + day));
    const stat = fs.statSync(path.join(dest, file));
    const record = {
      jobId,
      setId: SET,
      trigger: "scheduled",
      destination: dest,
      file,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      snapshotAt: new Date(2026, 11, day, 2).toISOString(),
      categories: ALL,
      omissions: [],
      degraded: false,
      ...over,
    };
    inventory.recordPublication(record);
    manifests.set(path.join(dest, file), { jobId, setId: record.setId });
    return record;
  };
  const readManifest = async (file) => {
    const m = manifests.get(file);
    if (!m) throw Object.assign(new Error("not a backup"), { code: "BACKUP_NOT_ZIP" });
    return m;
  };
  return { dest, inventory, publish, readManifest, manifests };
}

const policy = { daily: 2, weekly: 0, monthly: 0, capBytes: null };
const now = new Date(2026, 11, 24);

test("prunes only recorded archives of this set in this folder", async (t) => {
  const s = setup(t);
  const old1 = s.publish("job_aaaaaaaa_0001", 20);
  const old2 = s.publish("job_aaaaaaaa_0002", 21);
  s.publish("job_aaaaaaaa_0003", 22);
  const newest = s.publish("job_aaaaaaaa_0004", 23);
  // A manual backup and another install's set in the same folder, and a copy under another name.
  s.publish("job_bbbbbbbb_0001", 19, { setId: "manual" });
  s.publish("job_bbbbbbbb_0002", 18, { setId: "nightly-ffffffffffffffffffffffffffffffff" });
  fs.copyFileSync(path.join(s.dest, old1.file), path.join(s.dest, "copy-of-old.zip"));
  fs.writeFileSync(path.join(s.dest, "notes.txt"), "mine");

  const r = await pruneSet({ inventory: s.inventory, destination: s.dest, setId: SET, policy, justPublished: newest.jobId, readManifest: s.readManifest, now });
  assert.deepEqual(r.pruned.map((p) => p.file).sort(), [old1.file, old2.file].sort());
  assert.ok(r.pruned.every((p) => p.reason === "count"));
  assert.deepEqual(r.warnings, []);
  const left = fs.readdirSync(s.dest).sort();
  assert.ok(left.includes("copy-of-old.zip") && left.includes("notes.txt"));
  assert.equal(left.filter((f) => f.endsWith(".zip")).length, 5);
  assert.deepEqual(
    s.inventory.publications().map((p) => p.jobId).sort(),
    ["job_aaaaaaaa_0003", "job_aaaaaaaa_0004", "job_bbbbbbbb_0001", "job_bbbbbbbb_0002"]
  );
});

test("a file changed since it was published, or not ours by its manifest, is left alone", async (t) => {
  const s = setup(t);
  const changed = s.publish("job_aaaaaaaa_0001", 20);
  const swapped = s.publish("job_aaaaaaaa_0002", 21);
  s.publish("job_aaaaaaaa_0003", 22);
  const newest = s.publish("job_aaaaaaaa_0004", 23);
  fs.appendFileSync(path.join(s.dest, changed.file), "x");
  s.manifests.set(path.join(s.dest, swapped.file), { jobId: "job_zzzzzzzz_9999", setId: SET });

  const r = await pruneSet({ inventory: s.inventory, destination: s.dest, setId: SET, policy, justPublished: newest.jobId, readManifest: s.readManifest, now });
  assert.deepEqual(r.pruned, []);
  assert.deepEqual(r.warnings.map((w) => [w.code, w.file]).sort(), [
    ["changed-since-published", changed.file],
    ["not-ours", swapped.file],
  ]);
  assert.ok(fs.existsSync(path.join(s.dest, changed.file)) && fs.existsSync(path.join(s.dest, swapped.file)));
});

test("a record whose file is gone is forgotten; a folder elsewhere isn't this one", async (t) => {
  const s = setup(t);
  const gone = s.publish("job_aaaaaaaa_0001", 20);
  const newest = s.publish("job_aaaaaaaa_0002", 23);
  s.publish("job_aaaaaaaa_0003", 10, { destination: "F:\\other" });
  fs.rmSync(path.join(s.dest, gone.file));
  const r = await pruneSet({ inventory: s.inventory, destination: s.dest, setId: SET, policy, justPublished: newest.jobId, readManifest: s.readManifest, now });
  assert.deepEqual(r.pruned, []);
  assert.deepEqual(s.inventory.publications().map((p) => p.jobId).sort(), ["job_aaaaaaaa_0002", "job_aaaaaaaa_0003"]);
});

test("the inventory keeps every nightly record and the newest 500 of other sets", (t) => {
  const s = setup(t);
  for (let i = 0; i < 503; i++) {
    s.inventory.recordPublication({
      jobId: `job_manual_${String(i).padStart(4, "0")}`,
      setId: "manual",
      destination: s.dest,
      file: `m${i}.zip`,
      size: 1,
      snapshotAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      categories: ALL,
    });
  }
  s.publish("job_aaaaaaaa_0001", 1);
  const list = s.inventory.publications();
  assert.equal(list.filter((p) => p.setId === "manual").length, 500);
  assert.ok(!list.some((p) => p.jobId === "job_manual_0000"));
  assert.ok(list.some((p) => p.setId === SET));
  s.inventory.recordAttempt({ setId: SET, slot: "2026-12-14T10:00:00.000Z", at: "2026-12-14T10:05:00.000Z", exitCode: 4 });
  assert.equal(s.inventory.attempts().length, 1);
});
