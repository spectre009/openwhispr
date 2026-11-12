// Read-only reader for Chromium's localStorage LevelDB (`<userData>\Local Storage\leveldb`),
// enough to read one origin's keys from a profile that another app holds open: table files
// (.ldb/.sst, raw or snappy blocks) and write-ahead logs (.log). The newest sequence number
// wins per key, and a deletion hides older values. Nothing is written.

const fs = require("fs");
const path = require("path");

const TABLE_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);
const FOOTER_SIZE = 48;
const LOG_BLOCK_SIZE = 32768;
const LOG_HEADER_SIZE = 7;
const TYPE_DELETION = 0;
const TYPE_VALUE = 1;

function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, pos };
    shift += 7;
    if (shift > 63) throw new Error("varint too long");
  }
}

function decompressSnappy(input) {
  const header = readVarint(input, 0);
  const out = Buffer.alloc(header.value);
  let pos = header.pos;
  let outPos = 0;
  while (pos < input.length) {
    const tag = input[pos++];
    const kind = tag & 3;
    if (kind === 0) {
      let len = tag >> 2;
      if (len >= 60) {
        const bytes = len - 59;
        len = input.readUIntLE(pos, bytes);
        pos += bytes;
      }
      len += 1;
      if (outPos + len > out.length || pos + len > input.length) {
        throw new Error("snappy literal overruns");
      }
      input.copy(out, outPos, pos, pos + len);
      pos += len;
      outPos += len;
      continue;
    }
    let len;
    let offset;
    if (kind === 1) {
      len = ((tag >> 2) & 7) + 4;
      offset = ((tag >> 5) << 8) | input[pos++];
    } else if (kind === 2) {
      len = (tag >> 2) + 1;
      offset = input.readUInt16LE(pos);
      pos += 2;
    } else {
      len = (tag >> 2) + 1;
      offset = input.readUInt32LE(pos);
      pos += 4;
    }
    if (offset === 0 || offset > outPos || outPos + len > out.length) {
      throw new Error("bad snappy copy");
    }
    // A copy may overlap its own output (run-length style), so go byte by byte.
    for (let i = 0; i < len; i++) out[outPos + i] = out[outPos - offset + i];
    outPos += len;
  }
  if (outPos !== out.length) throw new Error("snappy length mismatch");
  return out;
}

// LevelDB's internal key: user key + 8 bytes (sequence << 8 | type), little-endian.
function splitInternalKey(internalKey) {
  const n = internalKey.length - 8;
  if (n < 0) throw new Error("internal key too short");
  const type = internalKey[n];
  const seq = internalKey.readUIntLE(n + 1, 6) + internalKey[n + 7] * 2 ** 48;
  return { key: internalKey.subarray(0, n), type, seq };
}

function blockEntries(block) {
  const numRestarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - numRestarts * 4;
  const entries = [];
  let pos = 0;
  let lastKey = Buffer.alloc(0);
  while (pos < end) {
    const shared = readVarint(block, pos);
    const nonShared = readVarint(block, shared.pos);
    const valueLen = readVarint(block, nonShared.pos);
    pos = valueLen.pos;
    const key = Buffer.concat([
      lastKey.subarray(0, shared.value),
      block.subarray(pos, pos + nonShared.value),
    ]);
    pos += nonShared.value;
    const value = block.subarray(pos, pos + valueLen.value);
    pos += valueLen.value;
    entries.push({ key, value });
    lastKey = key;
  }
  return entries;
}

function readBlock(file, offset, size) {
  const data = file.subarray(offset, offset + size);
  const type = file[offset + size];
  if (type === 0) return data;
  if (type === 1) return decompressSnappy(data);
  throw new Error(`unsupported block compression ${type}`);
}

function readHandle(buf, pos) {
  const offset = readVarint(buf, pos);
  const size = readVarint(buf, offset.pos);
  return { offset: offset.value, size: size.value, pos: size.pos };
}

// Every { key, value, seq, type } in a table file (.ldb / .sst).
function tableEntries(file) {
  if (file.length < FOOTER_SIZE) throw new Error("table too short");
  const footer = file.subarray(file.length - FOOTER_SIZE);
  if (!footer.subarray(FOOTER_SIZE - 8).equals(TABLE_MAGIC)) throw new Error("not a table file");
  const metaindex = readHandle(footer, 0);
  const index = readHandle(footer, metaindex.pos);
  const entries = [];
  for (const handleEntry of blockEntries(readBlock(file, index.offset, index.size))) {
    const handle = readHandle(handleEntry.value, 0);
    for (const entry of blockEntries(readBlock(file, handle.offset, handle.size))) {
      const internal = splitInternalKey(entry.key);
      entries.push({
        key: internal.key,
        value: entry.value,
        seq: internal.seq,
        type: internal.type,
      });
    }
  }
  return entries;
}

// Physical log records reassembled into the write batches they carry. A record
// cut short at the end (still being written) is ignored.
function logBatches(file) {
  const batches = [];
  let pending = null;
  let pos = 0;
  while (pos + LOG_HEADER_SIZE <= file.length) {
    const blockLeft = LOG_BLOCK_SIZE - (pos % LOG_BLOCK_SIZE);
    if (blockLeft < LOG_HEADER_SIZE) {
      pos += blockLeft;
      continue;
    }
    const length = file.readUInt16LE(pos + 4);
    const type = file[pos + 6];
    const start = pos + LOG_HEADER_SIZE;
    if (type === 0 && length === 0) {
      pos += blockLeft;
      continue;
    }
    if (start + length > file.length) break;
    const data = file.subarray(start, start + length);
    pos = start + length;
    if (type === 1) {
      batches.push(data);
      pending = null;
    } else if (type === 2) {
      pending = [data];
    } else if (type === 3 && pending) {
      pending.push(data);
    } else if (type === 4 && pending) {
      pending.push(data);
      batches.push(Buffer.concat(pending));
      pending = null;
    }
  }
  return batches;
}

function batchEntries(batch) {
  if (batch.length < 12) return [];
  const baseSeq = batch.readUIntLE(0, 6) + batch[6] * 2 ** 48;
  const count = batch.readUInt32LE(8);
  const entries = [];
  let pos = 12;
  for (let i = 0; i < count && pos < batch.length; i++) {
    const type = batch[pos++];
    if (type !== TYPE_VALUE && type !== TYPE_DELETION) break;
    const keyLen = readVarint(batch, pos);
    const key = batch.subarray(keyLen.pos, keyLen.pos + keyLen.value);
    pos = keyLen.pos + keyLen.value;
    let value = null;
    if (type === TYPE_VALUE) {
      const valueLen = readVarint(batch, pos);
      value = batch.subarray(valueLen.pos, valueLen.pos + valueLen.value);
      pos = valueLen.pos + valueLen.value;
    }
    entries.push({ key, value, seq: baseSeq + i, type });
  }
  return entries;
}

function logEntries(file) {
  return logBatches(file).flatMap(batchEntries);
}

// Raw key (as a latin1 string) → value Buffer: the newest sequence per key, deletions applied.
function mergeEntries(entries) {
  const newest = new Map();
  for (const entry of entries) {
    const id = entry.key.toString("latin1");
    const seen = newest.get(id);
    if (!seen || entry.seq > seen.seq) newest.set(id, entry);
  }
  const result = new Map();
  for (const [id, entry] of newest) {
    if (entry.type === TYPE_VALUE) result.set(id, entry.value);
  }
  return result;
}

// Chromium's DOM storage strings: a leading 0 means UTF-16LE, 1 means Latin-1.
function decodeStorageString(buf) {
  if (!buf || buf.length === 0) return "";
  const body = buf.subarray(1);
  if (buf[0] === 0) return body.toString("utf16le");
  if (buf[0] === 1) return body.toString("latin1");
  return null;
}

// One origin's localStorage ({ key: value }) from merged entries. Origins are
// serialized without a trailing slash: "file://", "http://localhost:5183".
function localStorageForOrigin(merged, origin) {
  const prefix = `_${origin}\u0000`;
  const items = {};
  for (const [id, value] of merged) {
    if (!id.startsWith(prefix)) continue;
    const key = decodeStorageString(Buffer.from(id.slice(prefix.length), "latin1"));
    const decoded = decodeStorageString(value);
    if (key !== null && decoded !== null) items[key] = decoded;
  }
  return items;
}

function readLocalStorageDir(dir, origin) {
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".ldb" && ext !== ".sst" && ext !== ".log") continue;
    const file = fs.readFileSync(path.join(dir, name));
    entries.push(...(ext === ".log" ? logEntries(file) : tableEntries(file)));
  }
  return localStorageForOrigin(mergeEntries(entries), origin);
}

module.exports = {
  readVarint,
  decompressSnappy,
  splitInternalKey,
  blockEntries,
  tableEntries,
  logBatches,
  batchEntries,
  logEntries,
  mergeEntries,
  decodeStorageString,
  localStorageForOrigin,
  readLocalStorageDir,
};
