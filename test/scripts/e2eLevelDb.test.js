const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The e2e harness reads Stable's settings straight from Chromium's localStorage
// LevelDB (scripts/e2e/leveldb.js): snappy blocks, table files, write-ahead logs,
// newest-sequence-wins merging and Chromium's string encodings. These tests build
// the files the way LevelDB writes them.

const ldb = require("../../scripts/e2e/leveldb.js");

const ORIGIN = "http://localhost:5183";

function varint(value) {
  const bytes = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

const latin1Key = (key) =>
  Buffer.concat([
    Buffer.from(`_${ORIGIN}\u0000`, "latin1"),
    Buffer.from([1]),
    Buffer.from(key, "latin1"),
  ]);
const latin1Value = (value) => Buffer.concat([Buffer.from([1]), Buffer.from(value, "latin1")]);
const utf16Value = (value) => Buffer.concat([Buffer.from([0]), Buffer.from(value, "utf16le")]);

function internalKey(userKey, seq, type) {
  const trailer = Buffer.alloc(8);
  trailer.writeUIntLE(seq * 256 + type, 0, 6);
  trailer[6] = 0;
  trailer[7] = 0;
  // seq * 256 fits in 6 bytes for these tests.
  return Buffer.concat([userKey, trailer]);
}

// A data block with every key a restart point after the first, prefix-compressed.
function block(entries) {
  const parts = [];
  let last = Buffer.alloc(0);
  for (const { key, value } of entries) {
    let shared = 0;
    while (shared < last.length && shared < key.length && last[shared] === key[shared]) shared++;
    parts.push(varint(shared), varint(key.length - shared), varint(value.length));
    parts.push(key.subarray(shared), value);
    last = key;
  }
  const restarts = Buffer.alloc(8);
  restarts.writeUInt32LE(0, 0);
  restarts.writeUInt32LE(1, 4);
  return Buffer.concat([...parts, restarts]);
}

// Snappy with literals only (valid, if not compressed).
function snappyLiterals(data) {
  const parts = [varint(data.length)];
  for (let pos = 0; pos < data.length; pos += 60) {
    const chunk = data.subarray(pos, pos + 60);
    parts.push(Buffer.from([(chunk.length - 1) << 2]), chunk);
  }
  return Buffer.concat(parts);
}

function table(dataBlocks) {
  const out = [];
  let offset = 0;
  const append = (contents, compression) => {
    const handle = { offset, size: contents.length };
    out.push(contents, Buffer.from([compression, 0, 0, 0, 0]));
    offset += contents.length + 5;
    return handle;
  };
  const index = [];
  for (const { entries, snappy } of dataBlocks) {
    const raw = block(entries);
    const handle = snappy ? append(snappyLiterals(raw), 1) : append(raw, 0);
    index.push({
      key: entries.at(-1).key,
      value: Buffer.concat([varint(handle.offset), varint(handle.size)]),
    });
  }
  const metaindex = append(block([]), 0);
  const indexHandle = append(block(index), 0);
  const handles = Buffer.concat([
    varint(metaindex.offset),
    varint(metaindex.size),
    varint(indexHandle.offset),
    varint(indexHandle.size),
  ]);
  const footer = Buffer.alloc(48);
  handles.copy(footer, 0);
  Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]).copy(footer, 40);
  return Buffer.concat([...out, footer]);
}

function writeBatch(seq, ops) {
  const header = Buffer.alloc(12);
  header.writeUIntLE(seq, 0, 6);
  header.writeUInt32LE(ops.length, 8);
  const parts = [header];
  for (const op of ops) {
    if (op.value === undefined) parts.push(Buffer.from([0]), varint(op.key.length), op.key);
    else
      parts.push(
        Buffer.from([1]),
        varint(op.key.length),
        op.key,
        varint(op.value.length),
        op.value
      );
  }
  return Buffer.concat(parts);
}

// Physical log records as LevelDB writes them: 32 KB blocks, fragments that
// never cross a block, zero padding when fewer than 7 bytes are left.
function logFile(batches) {
  const BLOCK = 32768;
  const out = [];
  let blockOffset = 0;
  for (const batch of batches) {
    let pos = 0;
    let first = true;
    do {
      const left = BLOCK - blockOffset;
      if (left < 7) {
        out.push(Buffer.alloc(left));
        blockOffset = 0;
      }
      const avail = BLOCK - blockOffset - 7;
      const length = Math.min(avail, batch.length - pos);
      const end = pos + length === batch.length;
      const type = first && end ? 1 : first ? 2 : end ? 4 : 3;
      const header = Buffer.alloc(7);
      header.writeUInt16LE(length, 4);
      header[6] = type;
      out.push(header, batch.subarray(pos, pos + length));
      blockOffset += 7 + length;
      pos += length;
      first = false;
    } while (pos < batch.length);
  }
  return Buffer.concat(out);
}

test("snappy literals and back-references, including overlapping copies", () => {
  // "abc" then a 9-byte copy from 3 back: an overlapping copy.
  const copy1 = Buffer.from([12, 0x08, 0x61, 0x62, 0x63, ((9 - 4) << 2) | 1, 3]);
  assert.equal(ldb.decompressSnappy(copy1).toString(), "abcabcabcabc");
  // A two-byte-offset copy (tag 2).
  const copy2 = Buffer.from([8, 0x0c, 0x77, 0x78, 0x79, 0x7a, ((4 - 1) << 2) | 2, 4, 0]);
  assert.equal(ldb.decompressSnappy(copy2).toString(), "wxyzwxyz");
  // A literal longer than 60 bytes takes its length from the next byte.
  const long = Buffer.alloc(100, 0x41);
  const encoded = Buffer.concat([varint(100), Buffer.from([60 << 2, 99]), long]);
  assert.equal(ldb.decompressSnappy(encoded).toString(), "A".repeat(100));
  assert.throws(
    () => ldb.decompressSnappy(Buffer.from([4, ((4 - 4) << 2) | 1, 1])),
    /bad snappy copy/
  );
});

test("table files: prefix-compressed keys in raw and snappy blocks, with sequence and type", () => {
  const file = table([
    {
      entries: [
        { key: internalKey(latin1Key("alpha"), 5, 1), value: latin1Value("one") },
        { key: internalKey(latin1Key("alphabet"), 6, 1), value: latin1Value("two") },
      ],
    },
    {
      snappy: true,
      entries: [{ key: internalKey(latin1Key("beta"), 7, 0), value: Buffer.alloc(0) }],
    },
  ]);
  const entries = ldb.tableEntries(file);
  assert.deepEqual(
    entries.map((e) => [e.key.toString("latin1").split("\u0000")[1].slice(1), e.seq, e.type]),
    [
      ["alpha", 5, 1],
      ["alphabet", 6, 1],
      ["beta", 7, 0],
    ]
  );
  assert.throws(() => ldb.tableEntries(Buffer.alloc(60)), /not a table file/);
});

test("logs: batches reassembled across blocks; a record cut short is ignored", () => {
  const big = latin1Value("x".repeat(40000));
  const batches = [
    writeBatch(10, [{ key: latin1Key("small"), value: latin1Value("s") }]),
    writeBatch(11, [{ key: latin1Key("big"), value: big }, { key: latin1Key("small") }]),
  ];
  const file = logFile(batches);
  assert.ok(file.length > 32768, "the second batch spans blocks");
  const entries = ldb.logEntries(file);
  assert.deepEqual(
    entries.map((e) => [e.key.toString("latin1").split("\u0000")[1].slice(1), e.seq, e.type]),
    [
      ["small", 10, 1],
      ["big", 11, 1],
      ["small", 12, 0],
    ]
  );
  assert.equal(entries[1].value.length, big.length);
  const truncated = ldb.logEntries(file.subarray(0, file.length - 10));
  assert.equal(truncated.length, 1, "only the complete first batch");
});

test("the newest sequence wins, a deletion hides older values, and strings decode", () => {
  const merged = ldb.mergeEntries([
    { key: latin1Key("a"), value: latin1Value("old"), seq: 1, type: 1 },
    { key: latin1Key("a"), value: latin1Value("new"), seq: 9, type: 1 },
    { key: latin1Key("b"), value: latin1Value("gone"), seq: 2, type: 1 },
    { key: latin1Key("b"), value: null, seq: 3, type: 0 },
    { key: latin1Key("c"), value: utf16Value("Grüße ✓"), seq: 4, type: 1 },
    {
      key: Buffer.from("_file://\u0000\u0001a", "latin1"),
      value: latin1Value("other"),
      seq: 5,
      type: 1,
    },
    { key: Buffer.from("VERSION"), value: Buffer.from("1"), seq: 6, type: 1 },
  ]);
  assert.deepEqual(ldb.localStorageForOrigin(merged, ORIGIN), { a: "new", c: "Grüße ✓" });
  assert.deepEqual(ldb.localStorageForOrigin(merged, "file://"), { a: "other" });
  assert.equal(ldb.decodeStorageString(Buffer.alloc(0)), "");
  assert.equal(ldb.decodeStorageString(Buffer.from([7, 65])), null);
});

test("a profile folder: tables and logs together, the log's newer writes winning", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-ldb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "000005.ldb"),
    table([
      {
        snappy: true,
        entries: [
          { key: internalKey(latin1Key("cleanupModel"), 3, 1), value: latin1Value("old-model") },
          { key: internalKey(latin1Key("useLocalWhisper"), 4, 1), value: latin1Value("true") },
        ],
      },
    ])
  );
  fs.writeFileSync(
    path.join(dir, "000007.log"),
    logFile([writeBatch(20, [{ key: latin1Key("cleanupModel"), value: latin1Value("new-model") }])])
  );
  fs.writeFileSync(path.join(dir, "CURRENT"), "MANIFEST-000001\n");
  fs.writeFileSync(path.join(dir, "LOCK"), "");
  assert.deepEqual(ldb.readLocalStorageDir(dir, ORIGIN), {
    cleanupModel: "new-model",
    useLocalWhisper: "true",
  });
});
