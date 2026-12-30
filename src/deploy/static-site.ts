import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { AppError } from '../errors.ts';
import { CADDY_STATIC_ROOT, STATIC_DIR, STATIC_INDEX } from './layout.ts';
import { parseZip } from './zip-site.ts';

// Static projects: a site is a set of files, uploaded as a zip, tar or tar.gz
// archive (or as files over MCP), written once to its own release folder and
// served by Caddy's file server. Nothing here follows a link or trusts a path.

/** The largest upload accepted, compressed. */
export const STATIC_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
/** The most a release may hold once unpacked. */
export const STATIC_UNPACKED_LIMIT_BYTES = 200 * 1024 * 1024;
export const STATIC_MAX_FILES = 10_000;
const MAX_PATH_LENGTH = 1024;
/** Releases kept on disk per project, besides the live one, for going back. */
export const STATIC_KEEP_RELEASES = 10;

export const RELEASE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
/** Compression ratio above which an unpacked zip is treated as a bomb. */
export const STATIC_ZIP_MAX_RATIO = 100;

export type SiteFile = { path: string; data: Buffer };

/** What a static route needs: the folder Caddy serves, as Caddy's container sees it. */
export type StaticFiles = { root: string; spa: boolean };

const invalid = (message: string) => new AppError('validation', message);

const mib = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MiB`;

/** "4.2 MB"-style sizes for logs and the UI. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/**
 * A relative path inside the site, as `a/b/c`, or null for the top folder
 * itself (`.` or `./`). Absolute paths, `..`, and control characters are refused.
 */
export function cleanSitePath(raw: string): string | null {
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw invalid(`${JSON.stringify(raw)}: control characters are not allowed in paths`);
  if (raw.startsWith('/')) throw invalid(`${raw}: absolute paths are not allowed; archive the folder's contents, e.g. tar -czf site.tar.gz -C dist .`);
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw invalid(`${raw}: .. is not allowed in paths`);
  if (parts.length === 0) return null;
  const path = parts.join('/');
  if (path.length > MAX_PATH_LENGTH) throw invalid(`${path.slice(0, 60)}…: paths are limited to ${MAX_PATH_LENGTH} characters`);
  return path;
}

/**
 * Checks a whole site: within the limits, no file where another needs a
 * folder, and an `index.html` at the top. Returns the total size.
 */
export function checkSite(files: SiteFile[]): number {
  if (files.length === 0) throw invalid('The site has no files');
  if (files.length > STATIC_MAX_FILES) throw invalid(`The site has ${files.length} files; the limit is ${STATIC_MAX_FILES}`);
  let total = 0;
  const paths = new Set<string>();
  for (const f of files) {
    if (paths.has(f.path)) throw invalid(`${f.path} appears twice`);
    paths.add(f.path);
    total += f.data.length;
  }
  if (total > STATIC_UNPACKED_LIMIT_BYTES) throw invalid(`The site is ${mib(total)} unpacked; the limit is ${mib(STATIC_UNPACKED_LIMIT_BYTES)}`);
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (paths.has(parent)) throw invalid(`${parent} is both a file and the folder of ${p}`);
    }
  }
  if (!paths.has(STATIC_INDEX)) {
    const nested = [...paths].filter((p) => p.endsWith(`/${STATIC_INDEX}`)).sort((a, b) => a.length - b.length)[0];
    throw invalid(nested
      ? `${STATIC_INDEX} must be at the top of the archive, but it is at ${nested}. Archive the folder's contents: tar -czf site.tar.gz -C ${nested.slice(0, -STATIC_INDEX.length - 1)} .`
      : `The site has no ${STATIC_INDEX} at its top`);
  }
  return total;
}

/**
 * The release digest: a hash of each path and its content, in path order.
 * It ignores archive details such as timestamps, so the same files always
 * give the same release.
 */
export function siteDigest(files: SiteFile[]): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(f.path).update('\0').update(createHash('sha256').update(f.data).digest('hex')).update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Files sent as text or base64, e.g. by an agent over MCP. */
export function siteFromFiles(list: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>): SiteFile[] {
  const files = list.map(({ path, content, encoding }) => {
    const clean = cleanSitePath(path);
    if (clean === null) throw invalid(`${JSON.stringify(path)} is not a file path`);
    if (encoding === 'base64' && !/^[A-Za-z0-9+/]*={0,2}$/.test(content.replace(/\s+/g, ''))) {
      throw invalid(`${clean}: content is not valid base64`);
    }
    return { path: clean, data: Buffer.from(encoding === 'base64' ? content.replace(/\s+/g, '') : content, encoding === 'base64' ? 'base64' : 'utf8') };
  });
  checkSite(files);
  return files;
}

export type ReadArchiveOptions = {
  /** Strip this folder prefix from every path, e.g. `dist`. */
  stripPrefix?: string;
  /**
   * When true, a single top-level folder that holds `index.html` is stripped,
   * so a zip of `site/index.html` deploys the same as one of `index.html`.
   */
  unwrap?: boolean;
};

/**
 * Reads a zip, tar or tar.gz archive into files. The format is taken from
 * the content (magic bytes), not the file name. Only regular files and
 * folders are allowed: links, devices and anything else make it invalid, so
 * nothing in a release can point outside it.
 */
export function readSiteArchive(bytes: Buffer, opts: ReadArchiveOptions = {}): SiteFile[] {
  const files = parseSiteArchive(bytes);
  const prepared = opts.stripPrefix || opts.unwrap ? unwrapSite(files, opts) : files;
  checkSite(prepared);
  return prepared;
}

/** Parses an archive without checking that it is a complete site. */
export function parseSiteArchive(bytes: Buffer): SiteFile[] {
  if (bytes.length === 0) throw invalid('The archive is empty; send the site as a zip, tar or tar.gz');
  if (bytes.length > STATIC_UPLOAD_LIMIT_BYTES) throw invalid(`The archive is larger than ${mib(STATIC_UPLOAD_LIMIT_BYTES)}`);
  const kind = archiveKind(bytes);
  if (kind === 'zip') {
    return parseZip(bytes, { maxRatio: STATIC_ZIP_MAX_RATIO, maxFiles: STATIC_MAX_FILES, maxUnpacked: STATIC_UNPACKED_LIMIT_BYTES })
      .map((f) => {
        const path = cleanSitePath(f.path);
        if (path === null) throw invalid(`${JSON.stringify(f.path)} is not a file path`);
        return { path, data: f.data };
      });
  }
  let tar = bytes;
  if (kind === 'gzip') {
    try {
      // Headers and padding add at most 1.5 KiB a file on top of the content.
      tar = gunzipSync(bytes, { maxOutputLength: STATIC_UNPACKED_LIMIT_BYTES + STATIC_MAX_FILES * 1536 + 1024 * 1024 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        throw invalid(`The archive unpacks to more than ${mib(STATIC_UNPACKED_LIMIT_BYTES)}`);
      }
      throw invalid(`The archive is not valid gzip: ${(err as Error).message}`);
    }
    if (archiveKind(tar) === 'zip') return parseSiteArchive(tar);
  } else if (kind !== 'tar') {
    throw invalid('The body is not a zip, tar or tar.gz archive');
  }
  return parseTar(tar);
}

/**
 * Drops a wrapping folder so `index.html` sits at the top. `stripPrefix`
 * names the folder; otherwise a single top-level folder is stripped when it
 * holds `index.html` and nothing at the archive root does.
 */
export function unwrapSite(files: SiteFile[], opts: { stripPrefix?: string; unwrap?: boolean } = {}): SiteFile[] {
  if (opts.stripPrefix !== undefined && opts.stripPrefix !== '') {
    const prefix = cleanSitePath(opts.stripPrefix);
    if (prefix === null) throw invalid('subdir must be a folder path inside the archive');
    const stripped: SiteFile[] = [];
    for (const f of files) {
      if (f.path === prefix) throw invalid(`${prefix} is a file, not a folder`);
      if (f.path.startsWith(`${prefix}/`)) stripped.push({ path: f.path.slice(prefix.length + 1), data: f.data });
    }
    if (stripped.length === 0) throw invalid(`The archive has no files under ${prefix}`);
    return stripped;
  }
  if (!opts.unwrap) return files;
  if (files.some((f) => f.path === STATIC_INDEX)) return files;
  const tops = new Set(files.map((f) => f.path.split('/')[0]!));
  if (tops.size !== 1) return files;
  const top = [...tops][0]!;
  if (!files.some((f) => f.path === `${top}/${STATIC_INDEX}`)) return files;
  return files
    .filter((f) => f.path.startsWith(`${top}/`))
    .map((f) => ({ path: f.path.slice(top.length + 1), data: f.data }));
}

/** zip, gzip, tar, or unknown, from the leading bytes. */
export function archiveKind(bytes: Buffer): 'zip' | 'gzip' | 'tar' | 'unknown' {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)) {
    return 'zip';
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip';
  if (bytes.length >= 262 && bytes.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  if (bytes.length >= 512 && looksLikeTar(bytes)) return 'tar';
  return 'unknown';
}

function looksLikeTar(bytes: Buffer): boolean {
  const h = bytes.subarray(0, 512);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  const stored = h.subarray(148, 156).toString('utf8').replace(/\0.*$/, '').trim();
  return /^[0-7]+$/.test(stored) && parseInt(stored, 8) === sum;
}

const BLOCK = 512;
const ENTRY_KINDS: Record<string, string> = {
  '1': 'a hard link', '2': 'a symlink', '3': 'a character device', '4': 'a block device', '6': 'a FIFO', K: 'a link',
};

function parseTar(tar: Buffer): SiteFile[] {
  const files = new Map<string, Buffer>();
  let longName: string | null = null;
  let paxPath: string | null = null;
  let headers = 0;
  let offset = 0;
  let ended = false;
  while (offset + BLOCK <= tar.length) {
    const h = tar.subarray(offset, offset + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    if (!checksumOk(h)) {
      throw invalid(headers === 0 ? 'The body is not a zip, tar or tar.gz archive' : 'The archive is corrupt (bad header checksum)');
    }
    headers++;
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]!);
    const size = tarNumber(h.subarray(124, 136));
    const start = offset + BLOCK;
    if (start + size > tar.length) throw invalid('The archive is truncated');
    const data = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') {
      paxPath = paxRecords(data).get('path') ?? paxPath;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      longName = cString(data);
      continue;
    }
    const name = paxPath ?? longName ?? headerName(h);
    paxPath = null;
    longName = null;

    if (type !== '0' && type !== '7' && type !== '5') {
      throw invalid(`${name} is ${ENTRY_KINDS[type] ?? `an unsupported entry (type ${JSON.stringify(type)})`}; a site may hold only files and folders`);
    }
    const path = cleanSitePath(name);
    if (type === '5' || path === null) continue;
    if (files.size >= STATIC_MAX_FILES && !files.has(path)) throw invalid(`The archive has more than ${STATIC_MAX_FILES} files`);
    // A later entry for the same path replaces the earlier one, as tar does.
    files.set(path, data);
  }
  // Bytes left over that are too few for a header: the archive was cut off.
  if (!ended && offset < tar.length) throw invalid('The archive is truncated');
  if (headers === 0) throw invalid('The archive has no files');
  return [...files].map(([path, data]) => ({ path, data }));
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  const stored = cString(h.subarray(148, 156)).trim();
  return /^[0-7]+$/.test(stored) && parseInt(stored, 8) === sum;
}

function tarNumber(field: Buffer): number {
  if (field[0]! & 0x80) throw invalid('The archive has an entry too large to be part of a site');
  const text = cString(field).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw invalid('The archive is corrupt (bad size field)');
  return parseInt(text, 8);
}

function cString(b: Buffer): string {
  const end = b.indexOf(0);
  return b.toString('utf8', 0, end === -1 ? b.length : end);
}

function headerName(h: Buffer): string {
  const name = cString(h.subarray(0, 100));
  const ustar = h.subarray(257, 262).toString('latin1') === 'ustar';
  const prefix = ustar ? cString(h.subarray(345, 500)) : '';
  return prefix ? `${prefix}/${name}` : name;
}

/** pax extended header records: `<length> <key>=<value>\n`. */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space === -1) break;
    const length = Number(data.toString('latin1', i, space));
    if (!Number.isInteger(length) || length <= 0 || i + length > data.length) throw invalid('The archive is corrupt (bad pax header)');
    const record = data.toString('utf8', space + 1, i + length - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    i += length;
  }
  return out;
}

/** The release folders of static projects under `<STACK_ROOT>/_static`. */
export class StaticReleases {
  readonly #root: string;

  constructor(deps: { stackRoot: string }) {
    this.#root = join(deps.stackRoot, STATIC_DIR);
  }

  /** `<STACK_ROOT>/_static/<project>`. */
  dir(project: string): string {
    return join(this.#root, project);
  }

  releaseDir(project: string, digest: string): string {
    return join(this.dir(project), hexOf(digest));
  }

  /** True when the release is on disk with its index.html. */
  has(project: string, digest: string): boolean {
    const index = join(this.releaseDir(project, digest), STATIC_INDEX);
    return existsSync(index) && lstatSync(index).isFile();
  }

  /**
   * Writes the release into a fresh folder and renames it into place, so a
   * release folder is always complete. A release already on disk is left as
   * it is, since the same digest means the same files. Returns true if written.
   */
  write(project: string, digest: string, files: SiteFile[]): boolean {
    const target = this.releaseDir(project, digest);
    if (this.has(project, digest)) return false;
    rmSync(target, { recursive: true, force: true }); // a partial leftover
    const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
    try {
      mkdirSync(tmp, { recursive: true, mode: 0o755 });
      for (const f of files) {
        const path = join(tmp, f.path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
        // 'wx' fails rather than writing through anything already there.
        writeFileSync(path, f.data, { flag: 'wx', mode: 0o644 });
      }
      renameSync(tmp, target);
      return true;
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      if (this.has(project, digest)) return false; // written meanwhile by another upload
      throw err;
    }
  }

  remove(project: string, digest: string): void {
    rmSync(this.releaseDir(project, digest), { recursive: true, force: true });
  }

  removeAll(project: string): void {
    rmSync(this.dir(project), { recursive: true, force: true });
  }

  /** The folder Caddy serves for a release, as its container sees it. */
  static caddyRoot(project: string, digest: string): string {
    return `${CADDY_STATIC_ROOT}/${project}/${hexOf(digest)}`;
  }

  static routeFiles(project: string, digest: string, spa: boolean): StaticFiles {
    return { root: StaticReleases.caddyRoot(project, digest), spa };
  }
}

function hexOf(digest: string): string {
  if (!RELEASE_DIGEST_PATTERN.test(digest)) throw new Error(`not a release digest: ${digest}`);
  return digest.slice('sha256:'.length);
}
