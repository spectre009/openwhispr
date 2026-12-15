// A ZIP writer and a hardened reader on node:zlib, for backups.
//
// Ported from Cortex's chat-archive (zip64.ts). Writer: every entry is ZIP64; the local header's
// CRC and zip64 sizes are patched in place once the data is written, so there are no data
// descriptors. The central directory always ends with a zip64 end record and locator, so more than
// 65,535 entries and more than 4 GiB both work. Names are UTF-8. Writes are synchronous (the caller
// runs in a utility process), but file members are copied in chunks with an awaited `gate` between
// them, so pause and cancel messages are handled while a large member is written.
//
// Reader: built for archives from anywhere. Every offset, size and count comes from the archive, so
// each is bounded before anything is allocated or inflated; names must be safe Windows paths that
// are unique case-insensitively; the local header must agree with the central one; members may not
// overlap; and every member is inflated as a stream with its output capped at its declared size.
const fs = require("fs");
const zlib = require("zlib");
const { WINDOWS_RESERVED_NAME } = require("../windowsReservedName");

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const VERSION_ZIP64 = 45;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const CHUNK = 4 * 1024 * 1024;

const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 200000,
  maxCentralDirectoryBytes: 64 * 1024 * 1024,
  maxNameBytes: 1024,
  maxPathLength: 240,
  maxTotalBytes: 256 * 1024 * 1024 * 1024,
});

class ZipError extends Error {
  constructor(message, code = "ZIP_INVALID") {
    super(message);
    this.code = code;
  }
}

const noGate = async () => {};

/** MS-DOS date and time, in local time; clamped to 1980-2107. */
function dosDateTime(mtimeMs) {
  let d = new Date(mtimeMs);
  if (!(d.getFullYear() >= 1980)) d = new Date(1980, 0, 1);
  if (d.getFullYear() > 2107) d = new Date(2107, 11, 31, 23, 59, 58);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// A member name that extracts to exactly one ordinary file under the destination on Windows:
// forward slashes only, no absolute or drive paths, no empty, "." or ".." segments, no characters
// Windows refuses or reads specially (":" names an alternate data stream), no device names, no
// trailing dot or space (Windows strips them, so two names would meet), no 8.3 short-name forms.
function memberNameProblem(name, { maxPathLength = DEFAULT_LIMITS.maxPathLength } = {}) {
  if (typeof name !== "string" || name.length === 0) return "empty";
  if (name.length > maxPathLength) return "too-long";
  if (name.includes("\\")) return "backslash";
  if (name.startsWith("/")) return "absolute";
  if (/^[a-z]:/i.test(name)) return "drive";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>:"|?*]/.test(name)) return "character";
  if (name.endsWith("/")) return "directory";
  for (const segment of name.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return "segment";
    if (/[. ]$/.test(segment)) return "trailing";
    if (WINDOWS_RESERVED_NAME.test(segment)) return "reserved";
    if (/~\d/.test(segment)) return "short-name";
  }
  return null;
}

// Two names that Windows would treat as the same file.
const nameKey = (name) => name.normalize("NFC").toLowerCase();

// ----------------------------------------------------------------------------------------------
// Writer
// ----------------------------------------------------------------------------------------------

class ZipWriter {
  constructor(fd, level) {
    this.fd = fd;
    this.level = level;
    this.pos = 0;
    this.records = [];
    this.names = new Set();
    this.closed = false;
  }

  static create(filePath, { level = 6 } = {}) {
    return new ZipWriter(fs.openSync(filePath, "wx"), level);
  }

  _write(buf, pos) {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(this.fd, buf, off, buf.length - off, pos + off);
  }

  _put(buf) {
    this._write(buf, this.pos);
    this.pos += buf.length;
  }

  _begin(name, store, mtimeMs) {
    if (this.closed) throw new ZipError("the archive is closed");
    const problem = memberNameProblem(name);
    if (problem) throw new ZipError(`unsafe member name (${problem}): ${name}`);
    const key = nameKey(name);
    if (this.names.has(key)) throw new ZipError(`duplicate member: ${name}`);
    this.names.add(key);
    const nameBuf = Buffer.from(name, "utf8");
    const { time, date } = dosDateTime(mtimeMs);
    const method = store ? 0 : 8;
    const at = this.pos;
    const h = Buffer.alloc(30 + nameBuf.length + 20);
    h.writeUInt32LE(SIG_LOCAL, 0);
    h.writeUInt16LE(VERSION_ZIP64, 4);
    h.writeUInt16LE(FLAG_UTF8, 6);
    h.writeUInt16LE(method, 8);
    h.writeUInt16LE(time, 10);
    h.writeUInt16LE(date, 12);
    h.writeUInt32LE(0, 14); // CRC, patched
    h.writeUInt32LE(MAX32, 18);
    h.writeUInt32LE(MAX32, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    h.writeUInt16LE(20, 28);
    nameBuf.copy(h, 30);
    h.writeUInt16LE(0x0001, 30 + nameBuf.length); // zip64 extra: sizes, patched
    h.writeUInt16LE(16, 32 + nameBuf.length);
    this._put(h);
    return { nameBuf, method, time, date, at };
  }

  _finish(b, crc, usize, csize) {
    const patch = Buffer.alloc(4);
    patch.writeUInt32LE(crc >>> 0, 0);
    this._write(patch, b.at + 14);
    const sizes = Buffer.alloc(16);
    sizes.writeBigUInt64LE(BigInt(usize), 0);
    sizes.writeBigUInt64LE(BigInt(csize), 8);
    this._write(sizes, b.at + 30 + b.nameBuf.length + 4);
    this.records.push({ ...b, crc, usize, csize, offset: b.at });
    return { crc: crc >>> 0, bytes: usize, compressed: csize };
  }

  /** A member whose bytes are in memory. */
  addBytes(name, data, { mtimeMs = Date.now(), store = false } = {}) {
    const b = this._begin(name, store, mtimeMs);
    const crc = zlib.crc32(data);
    const out = store ? data : zlib.deflateRawSync(data, { level: this.level });
    this._put(out);
    return this._finish(b, crc, data.length, out.length);
  }

  /**
   * A member copied from a file in chunks. `onChunk` sees each uncompressed chunk (for hashing);
   * `gate` is awaited before every chunk, so the caller can pause or abort (by throwing).
   */
  async addFile(name, filePath, { mtimeMs, store = false, onChunk, gate = noGate } = {}) {
    const fd = fs.openSync(filePath, "r");
    try {
      const b = this._begin(name, store, mtimeMs ?? fs.fstatSync(fd).mtimeMs);
      const buf = Buffer.allocUnsafe(CHUNK);
      let crc = 0;
      let usize = 0;
      let csize = 0;
      let pos = 0;
      const next = () => {
        const n = fs.readSync(fd, buf, 0, CHUNK, pos);
        pos += n;
        return n === 0 ? null : Buffer.from(buf.subarray(0, n));
      };
      if (store) {
        for (;;) {
          await gate();
          const chunk = next();
          if (!chunk) break;
          crc = zlib.crc32(chunk, crc);
          usize += chunk.length;
          onChunk?.(chunk);
          this._put(chunk);
          csize += chunk.length;
        }
      } else {
        const deflate = zlib.createDeflateRaw({ level: this.level });
        deflate.on("data", (c) => {
          this._put(c);
          csize += c.length;
        });
        const ended = new Promise((resolve, reject) => {
          deflate.once("end", resolve);
          deflate.once("error", reject);
        });
        for (;;) {
          await gate();
          const chunk = next();
          if (!chunk) break;
          crc = zlib.crc32(chunk, crc);
          usize += chunk.length;
          onChunk?.(chunk);
          if (!deflate.write(chunk)) await new Promise((r) => deflate.once("drain", r));
        }
        deflate.end();
        await ended;
      }
      return this._finish(b, crc, usize, csize);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Write the central directory, flush and close the file. Returns its size. */
  close() {
    if (this.closed) throw new ZipError("the archive is closed");
    this.closed = true;
    const cdStart = this.pos;
    for (const r of this.records) {
      const c = Buffer.alloc(46 + r.nameBuf.length + 28);
      c.writeUInt32LE(SIG_CENTRAL, 0);
      c.writeUInt16LE(VERSION_ZIP64, 4);
      c.writeUInt16LE(VERSION_ZIP64, 6);
      c.writeUInt16LE(FLAG_UTF8, 8);
      c.writeUInt16LE(r.method, 10);
      c.writeUInt16LE(r.time, 12);
      c.writeUInt16LE(r.date, 14);
      c.writeUInt32LE(r.crc >>> 0, 16);
      c.writeUInt32LE(MAX32, 20);
      c.writeUInt32LE(MAX32, 24);
      c.writeUInt16LE(r.nameBuf.length, 28);
      c.writeUInt16LE(28, 30);
      c.writeUInt16LE(0, 32);
      c.writeUInt16LE(0, 34);
      c.writeUInt16LE(0, 36);
      c.writeUInt32LE(0, 38);
      c.writeUInt32LE(MAX32, 42);
      r.nameBuf.copy(c, 46);
      const x = 46 + r.nameBuf.length;
      c.writeUInt16LE(0x0001, x);
      c.writeUInt16LE(24, x + 2);
      c.writeBigUInt64LE(BigInt(r.usize), x + 4);
      c.writeBigUInt64LE(BigInt(r.csize), x + 12);
      c.writeBigUInt64LE(BigInt(r.offset), x + 20);
      this._put(c);
    }
    const cdSize = this.pos - cdStart;
    const eocd64At = this.pos;
    const n = this.records.length;
    const e64 = Buffer.alloc(56);
    e64.writeUInt32LE(SIG_EOCD64, 0);
    e64.writeBigUInt64LE(44n, 4);
    e64.writeUInt16LE(VERSION_ZIP64, 12);
    e64.writeUInt16LE(VERSION_ZIP64, 14);
    e64.writeBigUInt64LE(BigInt(n), 24);
    e64.writeBigUInt64LE(BigInt(n), 32);
    e64.writeBigUInt64LE(BigInt(cdSize), 40);
    e64.writeBigUInt64LE(BigInt(cdStart), 48);
    this._put(e64);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(SIG_LOCATOR64, 0);
    loc.writeBigUInt64LE(BigInt(eocd64At), 8);
    loc.writeUInt32LE(1, 16);
    this._put(loc);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(Math.min(n, MAX16), 8);
    eocd.writeUInt16LE(Math.min(n, MAX16), 10);
    eocd.writeUInt32LE(Math.min(cdSize, MAX32), 12);
    eocd.writeUInt32LE(Math.min(cdStart, MAX32), 16);
    this._put(eocd);
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
    return this.pos;
  }

  /** Close without a central directory (the caller deletes the file). */
  abort() {
    if (this.closed) return;
    this.closed = true;
    try {
      fs.closeSync(this.fd);
    } catch {
      // already closed
    }
  }
}

// ----------------------------------------------------------------------------------------------
// Reader
// ----------------------------------------------------------------------------------------------

class ZipReader {
  constructor(fd, size, limits) {
    this.fd = fd;
    this.size = size;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.entries = [];
    this.byKey = new Map();
    this._parse();
  }

  static open(filePath, limits = {}) {
    const fd = fs.openSync(filePath, "r");
    try {
      return new ZipReader(fd, fs.fstatSync(fd).size, limits);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  close() {
    fs.closeSync(this.fd);
  }

  /** The entry named exactly `name`, or undefined. */
  get(name) {
    const entry = this.byKey.get(nameKey(name));
    return entry && entry.name === name ? entry : undefined;
  }

  _bytes(pos, len) {
    if (
      !Number.isSafeInteger(pos) ||
      !Number.isSafeInteger(len) ||
      pos < 0 ||
      len < 0 ||
      pos + len > this.size
    ) {
      throw new ZipError("truncated archive");
    }
    const b = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = fs.readSync(this.fd, b, off, len - off, pos + off);
      if (n === 0) throw new ZipError("truncated archive");
      off += n;
    }
    return b;
  }

  _parse() {
    const { size, limits } = this;
    if (size < 22) throw new ZipError("not a zip archive");
    const tailLen = Math.min(size, 22 + MAX16);
    const tail = this._bytes(size - tailLen, tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
        e = i;
        break;
      }
    }
    if (e < 0) throw new ZipError("no end of central directory record");
    const eocdAt = size - tailLen + e;
    if (tail.readUInt16LE(e + 4) !== 0 || tail.readUInt16LE(e + 6) !== 0) {
      throw new ZipError("multi-disk archives are not supported");
    }
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdStart = tail.readUInt32LE(e + 16);
    let directoryEnd = eocdAt;
    if (eocdAt >= 20) {
      const loc = this._bytes(eocdAt - 20, 20);
      if (loc.readUInt32LE(0) === SIG_LOCATOR64) {
        const at = Number(loc.readBigUInt64LE(8));
        if (!Number.isSafeInteger(at) || at + 56 > eocdAt - 20) {
          throw new ZipError("bad zip64 end of central directory locator");
        }
        const r = this._bytes(at, 56);
        if (r.readUInt32LE(0) !== SIG_EOCD64)
          throw new ZipError("bad zip64 end of central directory record");
        count = Number(r.readBigUInt64LE(32));
        cdSize = Number(r.readBigUInt64LE(40));
        cdStart = Number(r.readBigUInt64LE(48));
        directoryEnd = at;
      }
    }
    if (!Number.isSafeInteger(count) || count > limits.maxEntries) {
      throw new ZipError(`too many members (${count})`, "ZIP_LIMIT");
    }
    if (!Number.isSafeInteger(cdSize) || cdSize > limits.maxCentralDirectoryBytes) {
      throw new ZipError("central directory too large", "ZIP_LIMIT");
    }
    if (!Number.isSafeInteger(cdStart) || cdStart + cdSize !== directoryEnd) {
      throw new ZipError("central directory is not where the end record says");
    }
    const cd = this._bytes(cdStart, cdSize);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let p = 0;
    let total = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL)
        throw new ZipError("bad central directory");
      const flags = cd.readUInt16LE(p + 8);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length)
        throw new ZipError("bad central directory");
      if (nameLen > limits.maxNameBytes) throw new ZipError("member name too long", "ZIP_LIMIT");
      if (flags & FLAG_ENCRYPTED) throw new ZipError("encrypted members are not supported");
      if (!(flags & FLAG_UTF8)) throw new ZipError("member names must be UTF-8");
      const rawName = Buffer.from(cd.subarray(p + 46, p + 46 + nameLen));
      let name;
      try {
        name = decoder.decode(rawName);
      } catch {
        throw new ZipError("member name is not valid UTF-8");
      }
      const entry = {
        name,
        rawName,
        method: cd.readUInt16LE(p + 10),
        flags,
        crc: cd.readUInt32LE(p + 16) >>> 0,
        csize: cd.readUInt32LE(p + 20),
        usize: cd.readUInt32LE(p + 24),
        offset: cd.readUInt32LE(p + 42),
      };
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (x + 4 + len > xEnd) throw new ZipError("bad extra field");
        if (id === 0x0001) {
          let q = x + 4;
          const end = x + 4 + len;
          if (entry.usize === MAX32 && q + 8 <= end)
            ((entry.usize = Number(cd.readBigUInt64LE(q))), (q += 8));
          if (entry.csize === MAX32 && q + 8 <= end)
            ((entry.csize = Number(cd.readBigUInt64LE(q))), (q += 8));
          if (entry.offset === MAX32 && q + 8 <= end) entry.offset = Number(cd.readBigUInt64LE(q));
        }
        x += 4 + len;
      }
      for (const field of ["usize", "csize", "offset"]) {
        if (!Number.isSafeInteger(entry[field]) || entry[field] < 0)
          throw new ZipError(`${name}: bad ${field}`);
      }
      if (entry.method !== 0 && entry.method !== 8)
        throw new ZipError(`${name}: unsupported compression method ${entry.method}`);
      if (entry.method === 0 && entry.csize !== entry.usize)
        throw new ZipError(`${name}: stored sizes differ`);
      const problem = memberNameProblem(name, limits);
      if (problem)
        throw new ZipError(`unsafe member name (${problem}): ${name}`, "ZIP_UNSAFE_NAME");
      const key = nameKey(name);
      if (this.byKey.has(key)) throw new ZipError(`duplicate member: ${name}`, "ZIP_DUPLICATE");
      total += entry.usize;
      if (total > limits.maxTotalBytes)
        throw new ZipError("archive expands beyond the limit", "ZIP_LIMIT");
      this.entries.push(entry);
      this.byKey.set(key, entry);
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (p !== cd.length) throw new ZipError("bad central directory");
    // Local headers: where the directory says, agreeing with it, members not overlapping.
    const byOffset = [...this.entries].sort((a, b) => a.offset - b.offset);
    let previousEnd = 0;
    for (const entry of byOffset) {
      if (entry.offset < previousEnd) throw new ZipError(`${entry.name}: overlaps another member`);
      const h = this._bytes(entry.offset, 30);
      if (h.readUInt32LE(0) !== SIG_LOCAL) throw new ZipError(`${entry.name}: bad local header`);
      const localFlags = h.readUInt16LE(6);
      if (localFlags & (FLAG_ENCRYPTED | FLAG_DATA_DESCRIPTOR))
        throw new ZipError(`${entry.name}: unsupported local flags`);
      if (h.readUInt16LE(8) !== entry.method)
        throw new ZipError(`${entry.name}: local method differs`);
      const localCrc = h.readUInt32LE(14) >>> 0;
      if (localCrc !== 0 && localCrc !== entry.crc)
        throw new ZipError(`${entry.name}: local CRC differs`);
      const nameLen = h.readUInt16LE(26);
      const extraLen = h.readUInt16LE(28);
      const localName = this._bytes(entry.offset + 30, nameLen);
      if (localName.compare(entry.rawName) !== 0)
        throw new ZipError(`${entry.name}: local name differs`);
      entry.dataStart = entry.offset + 30 + nameLen + extraLen;
      const end = entry.dataStart + entry.csize;
      if (!Number.isSafeInteger(end) || end > cdStart)
        throw new ZipError(`${entry.name}: data runs past the directory`);
      previousEnd = end;
    }
  }

  /**
   * Stream a member to `onChunk`, then check its CRC and size. Inflate output is capped at the
   * declared size, so a member can't expand past what the directory promised.
   */
  async stream(entry, onChunk, { gate = noGate } = {}) {
    let pos = entry.dataStart;
    const end = pos + entry.csize;
    let crc = 0;
    let size = 0;
    const take = (b) => {
      size += b.length;
      if (size > entry.usize)
        throw new ZipError(`${entry.name}: expands past its declared size`, "ZIP_LIMIT");
      crc = zlib.crc32(b, crc);
      onChunk(b);
    };
    if (entry.method === 0) {
      while (pos < end) {
        await gate();
        const b = this._bytes(pos, Math.min(CHUNK, end - pos));
        pos += b.length;
        take(b);
      }
    } else {
      const inflate = zlib.createInflateRaw();
      let failure = null;
      inflate.on("data", (b) => {
        if (failure) return;
        try {
          take(b);
        } catch (error) {
          failure = error;
          inflate.destroy();
        }
      });
      const ended = new Promise((resolve, reject) => {
        inflate.once("end", resolve);
        inflate.once("close", () => (failure ? reject(failure) : resolve()));
        inflate.once("error", (err) =>
          reject(failure ?? new ZipError(`${entry.name}: ${err.message}`))
        );
      });
      const settled = ended.then(
        () => {},
        () => {}
      );
      while (pos < end && !failure && !inflate.destroyed) {
        await gate();
        const b = this._bytes(pos, Math.min(CHUNK, end - pos));
        pos += b.length;
        // Wait for room, or for the stream to fail or close: a sink that throws (or an inflate
        // error) destroys it, and 'drain' never comes.
        if (!inflate.write(b))
          await Promise.race([new Promise((r) => inflate.once("drain", r)), settled]);
      }
      if (!failure && !inflate.destroyed) inflate.end();
      await ended;
      if (failure) throw failure;
    }
    if (size !== entry.usize)
      throw new ZipError(`${entry.name}: ${size} bytes, expected ${entry.usize}`);
    if (crc >>> 0 !== entry.crc) throw new ZipError(`${entry.name}: CRC-32 mismatch`);
  }

  /** A small member's bytes (the manifest), refused above `maxBytes`. */
  async read(entry, { maxBytes }) {
    if (entry.usize > maxBytes) throw new ZipError(`${entry.name}: too large`, "ZIP_LIMIT");
    const parts = [];
    await this.stream(entry, (b) => parts.push(b));
    return Buffer.concat(parts);
  }
}

module.exports = {
  ZipWriter,
  ZipReader,
  ZipError,
  memberNameProblem,
  nameKey,
  dosDateTime,
  DEFAULT_LIMITS,
  CHUNK,
};
