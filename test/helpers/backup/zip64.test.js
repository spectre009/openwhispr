const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const { ZipWriter, ZipReader, ZipError, memberNameProblem } = require("../../../src/helpers/backup/zip64");
const { buildZip, withClaimedEntries } = require("../skills/zipFixture");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-zip64-"));
  // fs.promises.rm: Electron's Node rmSync can't remove a file whose handle is still closing.
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function sha(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function readAll(reader) {
  const out = {};
  for (const entry of reader.entries) {
    const parts = [];
    await reader.stream(entry, (b) => parts.push(b));
    out[entry.name] = Buffer.concat(parts);
  }
  return out;
}

function openBytes(t, bytes, limits) {
  const file = path.join(tempDir(t), "in.zip");
  fs.writeFileSync(file, bytes);
  return () => ZipReader.open(file, limits);
}

test("files and bytes round-trip, stored and deflated, with per-chunk hashing", async (t) => {
  const dir = tempDir(t);
  const big = crypto.randomBytes(9 * 1024 * 1024 + 123); // spans three 4 MB chunks
  const text = Buffer.from("héllo wörld\n".repeat(5000));
  fs.writeFileSync(path.join(dir, "big.bin"), big);
  fs.writeFileSync(path.join(dir, "text.txt"), text);
  const zipPath = path.join(dir, "out.zip");
  const writer = ZipWriter.create(zipPath);
  const hashes = {};
  let gates = 0;
  const gate = async () => {
    gates++;
  };
  for (const [name, file, store] of [
    ["recordings/big.bin", "big.bin", true],
    ["logs/text.txt", "text.txt", false],
  ]) {
    const h = crypto.createHash("sha256");
    await writer.addFile(name, path.join(dir, file), { store, gate, onChunk: (c) => h.update(c) });
    hashes[name] = h.digest("hex");
  }
  writer.addBytes("manifest.json", Buffer.from('{"a":1}'));
  writer.addBytes("settings/ünïcode.json", Buffer.from("{}"), { store: true });
  writer.close();

  assert.ok(gates >= 4, "the gate runs before every chunk");
  assert.equal(hashes["recordings/big.bin"], sha(big));
  assert.equal(hashes["logs/text.txt"], sha(text));

  const reader = ZipReader.open(zipPath);
  t.after(() => reader.close());
  const files = await readAll(reader);
  assert.deepEqual(Object.keys(files).sort(), ["logs/text.txt", "manifest.json", "recordings/big.bin", "settings/ünïcode.json"]);
  assert.equal(sha(files["recordings/big.bin"]), sha(big));
  assert.equal(sha(files["logs/text.txt"]), sha(text));
  assert.equal(reader.get("recordings/big.bin").method, 0);
  assert.equal(reader.get("logs/text.txt").method, 8);
  assert.equal(reader.get("RECORDINGS/big.bin"), undefined, "get() is exact");
  assert.equal((await reader.read(reader.get("manifest.json"), { maxBytes: 100 })).toString(), '{"a":1}');
  await assert.rejects(reader.read(reader.get("logs/text.txt"), { maxBytes: 10 }), { code: "ZIP_LIMIT" });
});

test("a gate that throws stops the member; the writer can still be aborted", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "a.bin"), crypto.randomBytes(5 * 1024 * 1024));
  const writer = ZipWriter.create(path.join(dir, "out.zip"));
  let calls = 0;
  await assert.rejects(
    writer.addFile("a.bin", path.join(dir, "a.bin"), {
      store: true,
      gate: async () => {
        if (++calls === 2) throw new Error("cancelled");
      },
    }),
    /cancelled/
  );
  writer.abort();
  fs.rmSync(path.join(dir, "out.zip"));
});

test("the writer refuses unsafe and duplicate names", (t) => {
  const writer = ZipWriter.create(path.join(tempDir(t), "out.zip"));
  t.after(() => writer.abort());
  writer.addBytes("a/Report.txt", Buffer.from("x"));
  assert.throws(() => writer.addBytes("A/report.TXT", Buffer.from("y")), ZipError);
  assert.throws(() => writer.addBytes("../evil", Buffer.from("y")), ZipError);
});

test("more than 65,535 members", async (t) => {
  const zipPath = path.join(tempDir(t), "many.zip");
  const writer = ZipWriter.create(zipPath, { level: 1 });
  const count = 70000;
  for (let i = 0; i < count; i++) writer.addBytes(`recordings/r${i}.webm`, Buffer.from(String(i)), { store: true });
  writer.close();
  const reader = ZipReader.open(zipPath);
  t.after(() => reader.close());
  assert.equal(reader.entries.length, count);
  const last = reader.get(`recordings/r${count - 1}.webm`);
  assert.equal((await reader.read(last, { maxBytes: 10 })).toString(), String(count - 1));
});

test("Windows' own Expand-Archive reads what the writer writes", { skip: process.platform !== "win32" }, async (t) => {
  const dir = tempDir(t);
  const zipPath = path.join(dir, "x.zip");
  const writer = ZipWriter.create(zipPath);
  writer.addBytes("database/a.txt", Buffer.from("alpha"));
  writer.addBytes("recordings/b.webm", crypto.randomBytes(2048), { store: true });
  writer.close();
  const out = path.join(dir, "out");
  const { windowsPowerShellEnv } = require("../../../src/helpers/windowsPowerShell");
  const env = windowsPowerShellEnv();
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${out}'`],
    { env, encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(out, "database", "a.txt"), "utf8"), "alpha");
  assert.equal(fs.statSync(path.join(out, "recordings", "b.webm")).size, 2048);
});

test("member names: only plain relative Windows paths are safe", () => {
  for (const ok of ["manifest.json", "recordings/OpenWhispr-2026-10-21-08-37-58-3472.webm", "settings/skills/my-skill/SKILL.md", "logs/débug.log"]) {
    assert.equal(memberNameProblem(ok), null, ok);
  }
  const bad = {
    "": "empty",
    "a\\b": "backslash",
    "/etc/passwd": "absolute",
    "C:/x": "drive",
    "c:x": "drive",
    "a/../b": "segment",
    "./a": "segment",
    "a//b": "segment",
    "dir/": "directory",
    "file.txt:stream": "character",
    "a\u0001b": "character",
    "what?.txt": "character",
    "name. ": "trailing",
    "name.": "trailing",
    "logs/CON.txt": "reserved",
    "nul": "reserved",
    "PROGRA~1/x": "short-name",
    ["x".repeat(300)]: "too-long",
  };
  for (const [name, problem] of Object.entries(bad)) assert.equal(memberNameProblem(name), problem, JSON.stringify(name));
});

test("hostile archives are refused before anything is inflated", async (t) => {
  const cases = [
    ["duplicate names differing only in case", buildZip([{ path: "a.txt", data: "1" }, { path: "A.TXT", data: "2" }]), "ZIP_DUPLICATE"],
    ["a path out of the destination", buildZip([{ path: "../evil.txt", data: "x" }]), "ZIP_UNSAFE_NAME"],
    ["a device name", buildZip([{ path: "logs/aux.log", data: "x" }]), "ZIP_UNSAFE_NAME"],
    ["an alternate data stream", buildZip([{ path: "a.txt:hidden", data: "x" }]), "ZIP_UNSAFE_NAME"],
    ["a count no archive can hold", withClaimedEntries(buildZip([{ path: "a.txt", data: "x" }]), 50_000_000), "ZIP_LIMIT"],
    ["members sharing data", buildZip([{ path: "a.txt", data: "x" }, { path: "b.txt", sharesDataOf: 0 }]), "ZIP_INVALID"],
    ["names not marked UTF-8", buildZip([{ path: "a.txt", data: "x", utf8Names: false }]), "ZIP_INVALID"],
  ];
  for (const [what, bytes, code] of cases) {
    const open = openBytes(t, bytes);
    assert.throws(open, (e) => e instanceof ZipError && e.code === code, what);
  }
});

test("a member can't expand past its declared size, and a bad CRC fails", async (t) => {
  const bomb = buildZip([{ path: "a.bin", data: Buffer.alloc(8 * 1024 * 1024), deflate: true, declaredSize: 1024 }]);
  let reader = openBytes(t, bomb)();
  await assert.rejects(reader.stream(reader.entries[0], () => {}), { code: "ZIP_LIMIT" });
  reader.close();

  const badCrc = buildZip([{ path: "a.txt", data: "hello", crc: 12345 }]);
  reader = openBytes(t, badCrc)();
  await assert.rejects(reader.stream(reader.entries[0], () => {}), /CRC-32 mismatch|local CRC/);
  reader.close();
});

test("a total over the limit is refused from the directory alone", (t) => {
  const bytes = buildZip([{ path: "a.bin", data: "x", sizeInZip64: true, extra: zip64Extra(10n ** 12n, 1n) }]);
  assert.throws(openBytes(t, bytes, { maxTotalBytes: 1024 }), (e) => e.code === "ZIP_LIMIT" || e.code === "ZIP_INVALID");
});

test("a truncated archive fails", (t) => {
  const dir = tempDir(t);
  const zipPath = path.join(dir, "t.zip");
  const writer = ZipWriter.create(zipPath);
  writer.addBytes("a.txt", Buffer.from("hello world"));
  writer.close();
  const bytes = fs.readFileSync(zipPath);
  fs.writeFileSync(zipPath, bytes.subarray(0, bytes.length - 30));
  assert.throws(() => ZipReader.open(zipPath), ZipError);
});

test("a local header that disagrees with the directory fails", (t) => {
  const dir = tempDir(t);
  const zipPath = path.join(dir, "l.zip");
  const writer = ZipWriter.create(zipPath);
  writer.addBytes("a.txt", Buffer.from("hello"));
  writer.close();
  const bytes = fs.readFileSync(zipPath);
  bytes[30] = "b".charCodeAt(0); // first byte of the local name
  fs.writeFileSync(zipPath, bytes);
  assert.throws(() => ZipReader.open(zipPath), /local name differs/);
});

test("a member over 4 GiB", { skip: process.env.OPENWHISPR_BIG_ZIP_TESTS !== "1" }, async (t) => {
  const dir = tempDir(t);
  const src = path.join(dir, "big.bin");
  const size = 4 * 1024 ** 3 + 4096;
  const fd = fs.openSync(src, "w");
  const block = crypto.randomBytes(1024 * 1024);
  for (let written = 0; written < size; written += block.length) fs.writeSync(fd, block, 0, Math.min(block.length, size - written));
  fs.closeSync(fd);
  const zipPath = path.join(dir, "big.zip");
  const writer = ZipWriter.create(zipPath);
  await writer.addFile("recordings/big.bin", src, { store: true });
  writer.close();
  const reader = ZipReader.open(zipPath);
  t.after(() => reader.close());
  let n = 0;
  await reader.stream(reader.entries[0], (b) => (n += b.length));
  assert.equal(n, size);
});

function zip64Extra(usize, csize) {
  const x = Buffer.alloc(20);
  x.writeUInt16LE(0x0001, 0);
  x.writeUInt16LE(16, 2);
  x.writeBigUInt64LE(usize, 4);
  x.writeBigUInt64LE(csize, 12);
  return x;
}

// Guard against an accidental import cycle with zlib's crc32 being missing on old runtimes.
test("zlib.crc32 is available", () => assert.equal(typeof zlib.crc32, "function"));
