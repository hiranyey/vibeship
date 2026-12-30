import { crc32, inflateRawSync } from 'node:zlib';
import { AppError } from '../errors.ts';

// Zip archives of a static site. Parsed here, never by an external unzip, so
// every entry is checked before its bytes are kept: only stored or deflated
// files and folders, no encryption, no links.

const invalid = (message: string) => new AppError('validation', message);

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;

/** Unix file-type bits, from the high half of a zip's external attributes. */
const UNIX_TYPE = 0o170000;
const UNIX_FILE = 0o100000;
const UNIX_DIR = 0o040000;
const UNIX_LINK = 0o120000;

export type ZipFile = { path: string; data: Buffer };

/**
 * Reads a zip into files. Links, devices, encrypted entries and anything
 * that is not a regular file or folder are refused. Unpacked size is
 * checked as each file is inflated, so a zip bomb stops before it fills memory.
 */
export function parseZip(bytes: Buffer, opts: { maxRatio: number; maxFiles: number; maxUnpacked: number }): ZipFile[] {
  if (bytes.length < 22) throw invalid('The zip archive is truncated');
  const cd = centralDirectory(bytes);
  const files = new Map<string, Buffer>();
  let unpacked = 0;
  let compressedTotal = 0;

  for (const entry of cd) {
    if (entry.flags & 0x1) throw invalid(`${entry.name}: encrypted zip entries are not allowed`);
    if (entry.method !== 0 && entry.method !== 8) {
      throw invalid(`${entry.name}: zip compression method ${entry.method} is not supported; use stored or deflate`);
    }
    const unix = unixMode(entry);
    if (unix !== null) {
      const kind = unix & UNIX_TYPE;
      if (kind === UNIX_LINK) throw invalid(`${entry.name} is a symlink; a site may hold only files and folders`);
      if (kind !== 0 && kind !== UNIX_FILE && kind !== UNIX_DIR) {
        throw invalid(`${entry.name} is not a file or folder; a site may hold only files and folders`);
      }
    }
    const isDir = entry.name.endsWith('/') || (unix !== null && (unix & UNIX_TYPE) === UNIX_DIR) || (entry.external & 0x10) !== 0;
    if (isDir) continue;

    if (files.size >= opts.maxFiles && !files.has(normalizeName(entry.name))) {
      throw invalid(`The archive has more than ${opts.maxFiles} files`);
    }
    if (entry.uncompressed > opts.maxUnpacked) {
      throw invalid(`The archive unpacks to more than ${mib(opts.maxUnpacked)}`);
    }

    const raw = localData(bytes, entry);
    let data: Buffer;
    if (entry.method === 0) {
      data = raw;
    } else {
      try {
        const budget = Math.max(0, opts.maxUnpacked - unpacked);
        data = inflateRawSync(raw, { maxOutputLength: Math.min(entry.uncompressed || opts.maxUnpacked, budget) });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          throw invalid(`The archive unpacks to more than ${mib(opts.maxUnpacked)}`);
        }
        throw invalid(`${entry.name}: the zip entry is not valid deflate data`);
      }
    }
    if (entry.uncompressed !== 0 && data.length !== entry.uncompressed) {
      throw invalid(`${entry.name}: the zip entry's size does not match its header`);
    }
    if (crc32(data) !== entry.crc) throw invalid(`${entry.name}: the zip entry is corrupt (bad checksum)`);

    unpacked += data.length;
    compressedTotal += raw.length;
    if (unpacked > opts.maxUnpacked) {
      throw invalid(`The archive unpacks to more than ${mib(opts.maxUnpacked)}`);
    }
    if (raw.length > 0 && data.length / raw.length > opts.maxRatio && data.length > 64 * 1024) {
      throw invalid(`The archive's compression ratio is too high (over ${opts.maxRatio}:1); it looks like a zip bomb`);
    }

    files.set(normalizeName(entry.name), data);
  }

  if (compressedTotal > 0 && unpacked / compressedTotal > opts.maxRatio && unpacked > 1024 * 1024) {
    throw invalid(`The archive's compression ratio is too high (over ${opts.maxRatio}:1); it looks like a zip bomb`);
  }
  if (files.size === 0) throw invalid('The archive has no files');
  return [...files].map(([path, data]) => ({ path, data }));
}

type CdEntry = {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  uncompressed: number;
  localOffset: number;
  madeBy: number;
  external: number;
};

function centralDirectory(bytes: Buffer): CdEntry[] {
  const eocd = findEocd(bytes);
  let entries = bytes.readUInt16LE(eocd + 10);
  let cdSize = bytes.readUInt32LE(eocd + 12);
  let cdOffset = bytes.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const zip64 = zip64Directory(bytes, eocd);
    entries = zip64.entries;
    cdSize = zip64.size;
    cdOffset = zip64.offset;
  }
  if (cdOffset + cdSize > bytes.length) throw invalid('The zip archive is truncated');
  const out: CdEntry[] = [];
  let p = cdOffset;
  const end = cdOffset + cdSize;
  while (p + 46 <= end) {
    if (bytes.readUInt32LE(p) !== CENTRAL) throw invalid('The zip archive is corrupt (bad central directory)');
    const nameLen = bytes.readUInt16LE(p + 28);
    const extraLen = bytes.readUInt16LE(p + 30);
    const commentLen = bytes.readUInt16LE(p + 32);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > bytes.length) throw invalid('The zip archive is truncated');
    const extra = bytes.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    let compressed = bytes.readUInt32LE(p + 20);
    let uncompressed = bytes.readUInt32LE(p + 24);
    let localOffset = bytes.readUInt32LE(p + 42);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || localOffset === 0xffffffff) {
      const z = zip64Extra(extra, uncompressed === 0xffffffff, compressed === 0xffffffff, localOffset === 0xffffffff);
      uncompressed = z.uncompressed ?? uncompressed;
      compressed = z.compressed ?? compressed;
      localOffset = z.offset ?? localOffset;
    }
    out.push({
      name: bytes.subarray(p + 46, p + 46 + nameLen).toString('utf8'),
      flags: bytes.readUInt16LE(p + 8),
      method: bytes.readUInt16LE(p + 10),
      crc: bytes.readUInt32LE(p + 16),
      compressed,
      uncompressed,
      localOffset,
      madeBy: bytes.readUInt16LE(p + 4),
      external: bytes.readUInt32LE(p + 38),
    });
    p = next;
  }
  if (out.length !== entries) throw invalid('The zip archive is corrupt (wrong entry count)');
  return out;
}

function findEocd(bytes: Buffer): number {
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (bytes.readUInt32LE(i) !== EOCD) continue;
    const comment = bytes.readUInt16LE(i + 20);
    if (i + 22 + comment === bytes.length) return i;
  }
  throw invalid('The body is not a zip, tar or tar.gz archive');
}

function zip64Directory(bytes: Buffer, eocd: number): { entries: number; size: number; offset: number } {
  const locator = eocd - 20;
  if (locator < 0 || bytes.readUInt32LE(locator) !== ZIP64_LOCATOR) throw invalid('The zip archive is corrupt (missing zip64 locator)');
  const zip64At = Number(bytes.readBigUInt64LE(locator + 8));
  if (zip64At + 56 > bytes.length || bytes.readUInt32LE(zip64At) !== ZIP64_EOCD) {
    throw invalid('The zip archive is corrupt (bad zip64 directory)');
  }
  const entries = Number(bytes.readBigUInt64LE(zip64At + 32));
  const size = Number(bytes.readBigUInt64LE(zip64At + 40));
  const offset = Number(bytes.readBigUInt64LE(zip64At + 48));
  if (!Number.isSafeInteger(entries) || !Number.isSafeInteger(size) || !Number.isSafeInteger(offset)) {
    throw invalid('The zip archive is too large');
  }
  return { entries, size, offset };
}

function zip64Extra(extra: Buffer, needUncompressed: boolean, needCompressed: boolean, needOffset: boolean): {
  uncompressed?: number; compressed?: number; offset?: number;
} {
  let i = 0;
  while (i + 4 <= extra.length) {
    const id = extra.readUInt16LE(i);
    const size = extra.readUInt16LE(i + 2);
    const start = i + 4;
    if (start + size > extra.length) break;
    if (id === 0x0001) {
      let p = start;
      const take = () => {
        if (p + 8 > start + size) throw invalid('The zip archive is corrupt (bad zip64 extra field)');
        const n = Number(extra.readBigUInt64LE(p));
        p += 8;
        if (!Number.isSafeInteger(n)) throw invalid('The zip archive is too large');
        return n;
      };
      return {
        uncompressed: needUncompressed ? take() : undefined,
        compressed: needCompressed ? take() : undefined,
        offset: needOffset ? take() : undefined,
      };
    }
    i = start + size;
  }
  throw invalid('The zip archive is corrupt (missing zip64 sizes)');
}

function localData(bytes: Buffer, entry: CdEntry): Buffer {
  const p = entry.localOffset;
  if (p + 30 > bytes.length || bytes.readUInt32LE(p) !== LOCAL) throw invalid('The zip archive is corrupt (bad local header)');
  const nameLen = bytes.readUInt16LE(p + 26);
  const extraLen = bytes.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const end = start + entry.compressed;
  if (end > bytes.length) throw invalid('The zip archive is truncated');
  return bytes.subarray(start, end);
}

function unixMode(entry: CdEntry): number | null {
  const host = entry.madeBy >> 8;
  if (host !== 3 && host !== 19) return null; // Unix, macOS
  return entry.external >>> 16;
}

function normalizeName(name: string): string {
  return name.replace(/\\/g, '/');
}

const mib = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MiB`;
