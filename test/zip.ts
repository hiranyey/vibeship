import { crc32, deflateRawSync } from 'node:zlib';

/** One zip entry: a file by default. `unixMode` is the Unix st_mode, e.g. 0o120777 for a symlink. */
export type ZipEntry = {
  name: string;
  data?: string | Buffer;
  method?: 0 | 8;
  unixMode?: number;
};

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

/** A zip of stored or deflated files, with Unix modes when given. */
export function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.data ?? '');
    const method = e.method ?? 0;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const mode = e.unixMode ?? (e.name.endsWith('/') ? 0o040755 : 0o100644);
    const madeBy = 3 << 8 | 20; // Unix
    const external = (mode << 16) >>> 0;
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(crc), u32(payload.length), u32(raw.length), u16(name.length), u16(0), name, payload,
    ]);
    const central = Buffer.concat([
      u32(0x02014b50), u16(madeBy), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(crc), u32(payload.length), u32(raw.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(external), u32(offset), name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(cd.length), u32(offset), u16(0),
  ]);
  return Buffer.concat([...locals, cd, eocd]);
}

/** The same small site as test/tar.ts SITE, as zip entries. */
export const SITE_ZIP: ZipEntry[] = [
  { name: 'index.html', data: '<!doctype html><h1>Hello</h1>' },
  { name: 'css/site.css', data: 'h1 { color: teal; }' },
  { name: '404.html', data: '<h1>Not here</h1>' },
];
