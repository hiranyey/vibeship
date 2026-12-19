import { gzipSync } from 'node:zlib';

/** One tar entry: a file by default; `type` '5' is a folder, '2' a symlink, '1' a hard link. */
export type TarEntry = { name: string; data?: string | Buffer; type?: string; linkname?: string; pax?: boolean };

function header(name: string, size: number, type: string, linkname = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

/** A ustar archive, with pax headers for entries marked `pax` (long names). */
export function makeTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const type = e.type ?? '0';
    let name = e.name;
    if (e.pax) {
      const body = (len: number) => `${len} path=${e.name}\n`;
      let len = body(0).length;
      while (body(len).length !== len) len = body(len).length;
      const record = Buffer.from(body(len));
      parts.push(header('PaxHeader', record.length, 'x'), pad(record));
      name = e.name.slice(-90);
    }
    parts.push(header(name, type === '0' ? data.length : 0, type, e.linkname));
    if (type === '0') parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export const makeTarGz = (entries: TarEntry[]) => gzipSync(makeTar(entries));

/** A small valid site: index.html, a stylesheet and a 404 page. */
export const SITE: TarEntry[] = [
  { name: './', type: '5' },
  { name: './index.html', data: '<!doctype html><h1>Hello</h1>' },
  { name: './css/', type: '5' },
  { name: './css/site.css', data: 'h1 { color: teal; }' },
  { name: './404.html', data: '<h1>Not here</h1>' },
];
