import { lookup as dnsLookup } from 'node:dns/promises';
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../errors.ts';
import { STATIC_UPLOAD_LIMIT_BYTES } from './static-site.ts';

// Downloads a static site bundle from a URL the caller named. The URL is
// untrusted: only https (http behind a flag), public addresses only, and
// every redirect and DNS answer is checked again before a connection is made.

/** How many redirects a download may follow. */
export const STATIC_FETCH_MAX_REDIRECTS = 5;
/** The whole download, including redirects, must finish within this. */
export const STATIC_FETCH_TIMEOUT_MS = 30_000;

const invalid = (message: string) => new AppError('validation', message);

const blocked = new BlockList();
blocked.addSubnet('0.0.0.0', 8, 'ipv4');
blocked.addSubnet('10.0.0.0', 8, 'ipv4');
blocked.addSubnet('100.64.0.0', 10, 'ipv4');
blocked.addSubnet('127.0.0.0', 8, 'ipv4');
blocked.addSubnet('169.254.0.0', 16, 'ipv4');
blocked.addSubnet('172.16.0.0', 12, 'ipv4');
blocked.addSubnet('192.0.0.0', 24, 'ipv4');
blocked.addSubnet('192.168.0.0', 16, 'ipv4');
blocked.addSubnet('198.18.0.0', 15, 'ipv4');
blocked.addSubnet('224.0.0.0', 4, 'ipv4');
blocked.addSubnet('240.0.0.0', 4, 'ipv4');
blocked.addAddress('255.255.255.255', 'ipv4');
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addSubnet('ff00::', 8, 'ipv6');

const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'kubernetes',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

export type FetchLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export type BundleDownload = (url: string) => Promise<Buffer>;

export type DownloadOptions = {
  allowHttp?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  lookup?: FetchLookup;
  /** Tests only: allow loopback so a local fixture server can be reached. Other private ranges stay blocked. */
  allowPrivate?: boolean;
};

/** True when `ip` is loopback, private, link-local, multicast, or otherwise not a public unicast address. */
export function isBlockedAddress(ip: string, opts: { allowLoopback?: boolean } = {}): boolean {
  const mapped = ipv4Mapped(ip);
  if (mapped) return isBlockedAddress(mapped, opts);
  if (opts.allowLoopback && isLoopback(ip)) return false;
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) return blocked.check(ip, 'ipv6');
  return true;
}

function isLoopback(ip: string): boolean {
  if (ip === '::1') return true;
  if (isIP(ip) === 4) return ip.startsWith('127.');
  return false;
}

/**
 * Downloads `url` into a Buffer, streaming with a hard size cap. Temp files
 * are removed afterwards, including on failure.
 */
export async function downloadSiteBundle(url: string, opts: DownloadOptions = {}): Promise<Buffer> {
  const allowHttp = opts.allowHttp ?? false;
  const maxBytes = opts.maxBytes ?? STATIC_UPLOAD_LIMIT_BYTES;
  const timeoutMs = opts.timeoutMs ?? STATIC_FETCH_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? STATIC_FETCH_MAX_REDIRECTS;
  const lookup = opts.lookup ?? defaultLookup;
  const allowPrivate = opts.allowPrivate ?? false;
  const deadline = Date.now() + timeoutMs;

  let current = parseBundleUrl(url, allowHttp, allowPrivate);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw invalid('The download timed out');
    const target = await resolvePublic(current, lookup, allowPrivate);
    const res = await get(current, target, remaining);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.resume();
      const location = res.headers.location;
      if (!location) throw invalid(`The download failed: HTTP ${status} without a Location header`);
      if (hop === maxRedirects) throw invalid(`The download followed more than ${maxRedirects} redirects`);
      current = parseBundleUrl(new URL(location, current).href, allowHttp, allowPrivate);
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw invalid(`The download failed: HTTP ${status}`);
    }
    const declared = Number(res.headers['content-length'] ?? NaN);
    if (declared > maxBytes) {
      res.resume();
      throw invalid(`The archive is larger than ${mib(maxBytes)}`);
    }
    return await readCapped(res, maxBytes, deadline);
  }
  throw invalid(`The download followed more than ${maxRedirects} redirects`);
}

/** Parses and checks a bundle URL: http(s) only, no credentials, no blocked host names. */
export function parseBundleUrl(raw: string, allowHttp: boolean, allowPrivate = false): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('The url is not a valid URL');
  }
  if (url.protocol === 'http:') {
    if (!allowHttp) throw invalid('The url must use https');
  } else if (url.protocol !== 'https:') {
    throw invalid('The url must use https');
  }
  if (url.username || url.password) throw invalid('The url must not include a username or password');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw invalid('The url is not a valid URL');
  const loopbackName = host === 'localhost' || host.endsWith('.localhost');
  if (!(allowPrivate && loopbackName) && (BLOCKED_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    throw invalid('That host is not allowed');
  }
  if (isIP(host) && isBlockedAddress(host, { allowLoopback: allowPrivate })) throw invalid('That host is not allowed');
  return url;
}

async function resolvePublic(url: URL, lookup: FetchLookup, allowPrivate: boolean): Promise<{ address: string; family: 4 | 6 }> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isBlockedAddress(host, { allowLoopback: allowPrivate })) throw invalid('That host is not allowed');
    return { address: host, family: isIP(host) as 4 | 6 };
  }
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await lookup(host);
  } catch (err) {
    throw invalid(`The download failed: could not resolve ${host} (${(err as Error).message})`);
  }
  if (answers.length === 0) throw invalid(`The download failed: could not resolve ${host}`);
  if (answers.some((a) => isBlockedAddress(a.address, { allowLoopback: allowPrivate }))) throw invalid('That host is not allowed');
  const first = answers[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family }));
}

function get(url: URL, target: { address: string; family: 4 | 6 }, timeoutMs: number): Promise<IncomingMessage> {
  const lib = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return new Promise((resolve, reject) => {
    const req = lib({
      protocol: url.protocol,
      host: target.address,
      family: target.family,
      port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      servername: url.hostname.replace(/^\[|\]$/g, ''),
      headers: {
        Host: url.host,
        Accept: 'application/zip, application/gzip, application/x-tar, application/octet-stream, */*',
        'User-Agent': 'Vibeship',
      },
      timeout: timeoutMs,
    }, resolve);
    req.on('error', (err) => reject(invalid(`The download failed: ${err.message}`)));
    req.on('timeout', () => {
      req.destroy();
      reject(invalid('The download timed out'));
    });
    req.end();
  });
}

async function readCapped(res: IncomingMessage, maxBytes: number, deadline: number): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), 'vibeship-bundle-'));
  const path = join(dir, 'bundle');
  try {
    const out = createWriteStream(path);
    let total = 0;
    try {
      for await (const chunk of res) {
        if (Date.now() > deadline) {
          res.destroy();
          throw invalid('The download timed out');
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          res.destroy();
          throw invalid(`The archive is larger than ${mib(maxBytes)}`);
        }
        if (!out.write(buf)) await new Promise<void>((resolve, reject) => out.once('drain', resolve).once('error', reject));
      }
      await new Promise<void>((resolve, reject) => out.end((err: Error | null | undefined) => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      throw err;
    }
    return readFileSync(path);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw invalid(`The download failed: ${(err as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ipv4Mapped(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const rest = ip.slice(7);
    if (isIP(rest) === 4) return rest;
    // ::ffff:7f00:1 form
    const hex = rest.split(':');
    if (hex.length === 2) {
      const hi = parseInt(hex[0]!, 16);
      const lo = parseInt(hex[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      }
    }
  }
  return null;
}

const mib = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MiB`;
