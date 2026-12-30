import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type TestContext, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { generateMasterKey } from '../src/crypto/master-key.ts';
import { downloadSiteBundle, isBlockedAddress, parseBundleUrl } from '../src/deploy/fetch-bundle.ts';
import { readSiteArchive } from '../src/deploy/static-site.ts';
import { AppError } from '../src/errors.ts';
import { setup } from './helpers.ts';
import { makeTarGz, SITE } from './tar.ts';
import { makeZip, SITE_ZIP } from './zip.ts';

const ORIGIN = 'http://vibeship.localhost:8080';

const refusal = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof AppError, `expected an AppError, got ${String(err)}`);
    assert.equal(err.code, 'validation');
    return err.message;
  }
  assert.fail('expected a refusal');
};

function listen(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      t.after(() => new Promise<void>((done) => server.close(() => done())));
      resolve(`http://127.0.0.1:${port}`);
    });
    server.on('error', reject);
  });
}

test('zip, tar.gz and tar of a site are read from magic bytes, not the name', () => {
  const zip = readSiteArchive(makeZip(SITE_ZIP));
  assert.deepEqual(zip.map((f) => f.path).sort(), ['404.html', 'css/site.css', 'index.html']);
  assert.equal(zip.find((f) => f.path === 'index.html')!.data.toString(), '<!doctype html><h1>Hello</h1>');
  const gz = readSiteArchive(makeTarGz(SITE));
  assert.deepEqual(gz.map((f) => f.path).sort(), ['404.html', 'css/site.css', 'index.html']);
});

test('a wrapping folder is stripped automatically, or with subdir', () => {
  const wrapped = makeZip([
    { name: 'site/index.html', data: '<h1>wrap</h1>' },
    { name: 'site/app.js', data: '1' },
  ]);
  const auto = readSiteArchive(wrapped, { unwrap: true });
  assert.deepEqual(auto.map((f) => f.path).sort(), ['app.js', 'index.html']);
  const named = readSiteArchive(makeZip([
    { name: 'dist/index.html', data: '<h1>d</h1>' },
    { name: 'other.txt', data: 'no' },
  ]), { unwrap: true, stripPrefix: 'dist' });
  assert.deepEqual(named.map((f) => f.path), ['index.html']);
});

test('zip-slip, zip symlinks and a bad format are refused', () => {
  assert.match(
    (() => { try { readSiteArchive(makeZip([{ name: '../escape.html', data: 'x' }, { name: 'index.html', data: 'y' }])); } catch (e) { return (e as Error).message; } return ''; })(),
    /\.\. is not allowed/,
  );
  assert.match(
    (() => { try { readSiteArchive(makeZip([{ name: 'index.html', data: 'y' }, { name: 'passwd', data: '/etc/passwd', unixMode: 0o120777 }])); } catch (e) { return (e as Error).message; } return ''; })(),
    /passwd is a symlink/,
  );
  assert.equal(
    (() => { try { readSiteArchive(Buffer.from('not-an-archive')); } catch (e) { return (e as Error).message; } return ''; })(),
    'The body is not a zip, tar or tar.gz archive',
  );
});

test('a zip bomb is refused by compression ratio', () => {
  const bomb = makeZip([{ name: 'index.html', data: 'x' }, { name: 'zeros.bin', data: Buffer.alloc(256 * 1024), method: 8 }]);
  assert.match(
    (() => { try { readSiteArchive(bomb); } catch (e) { return (e as Error).message; } return ''; })(),
    /compression ratio is too high|zip bomb/,
  );
});

test('private, loopback, link-local and metadata addresses are blocked', async () => {
  assert.equal(isBlockedAddress('127.0.0.1'), true);
  assert.equal(isBlockedAddress('10.0.0.1'), true);
  assert.equal(isBlockedAddress('192.168.1.1'), true);
  assert.equal(isBlockedAddress('169.254.169.254'), true);
  assert.equal(isBlockedAddress('::1'), true);
  assert.equal(isBlockedAddress('8.8.8.8'), false);
  assert.equal(await refusal(() => parseBundleUrl('http://example.com/site.zip', false)), 'The url must use https');
  assert.equal(await refusal(() => parseBundleUrl('https://127.0.0.1/site.zip', false)), 'That host is not allowed');
  assert.equal(await refusal(() => parseBundleUrl('https://localhost/site.zip', false)), 'That host is not allowed');
  assert.equal(await refusal(() => parseBundleUrl('https://169.254.169.254/latest/meta-data', false)), 'That host is not allowed');
  assert.equal(await refusal(() => downloadSiteBundle('https://example.com/site.zip', {
    lookup: async () => [{ address: '10.1.2.3', family: 4 }],
  })), 'That host is not allowed');
  assert.equal(await refusal(() => downloadSiteBundle('https://cdn.example/site.zip', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })), 'That host is not allowed');
});

test('a download follows redirects only to public hosts, and caps size', async (t) => {
  const body = makeZip(SITE_ZIP);
  const origin = await listen(t, (req, res) => {
    if (req.url === '/go') {
      res.writeHead(302, { location: '/site.zip' });
      res.end();
      return;
    }
    if (req.url === '/private') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest' });
      res.end();
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'content-length': 200 });
      res.end(Buffer.alloc(200));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/zip' });
    res.end(body);
  });
  const local = { allowHttp: true, allowPrivate: true };
  const got = await downloadSiteBundle(`${origin}/go`, local);
  assert.deepEqual(got, body);
  assert.equal(await refusal(() => downloadSiteBundle(`${origin}/private`, local)), 'That host is not allowed');
  assert.match(await refusal(() => downloadSiteBundle(`${origin}/big`, { ...local, maxBytes: 50 })), /larger than/);
});

test('deploySiteFromUrl stores a release from a zip or tar.gz URL', async (t) => {
  const zip = makeZip(SITE_ZIP);
  const gz = makeTarGz(SITE);
  const s = setup(t, {
    downloadBundle: async (url) => {
      if (url.endsWith('wrapped.zip')) return makeZip([{ name: 'pkg/index.html', data: '<h1>w</h1>' }]);
      if (url.endsWith('.zip')) return zip;
      if (url.endsWith('.tar.gz')) return gz;
      throw new Error(`unexpected ${url}`);
    },
  });
  const p = s.projects.create(s.ctx, { kind: 'static', name: 'site' });
  const fromZip = await s.deploys.deploySiteFromUrl(s.ctx, p.id, { url: 'https://cdn.example/site.zip' }, 'api');
  await s.queue.idle();
  assert.equal(s.deploys.get(fromZip.deploy.id).status, 'healthy');
  assert.equal(fromZip.release.fileCount, 3);

  const fromGz = await s.deploys.deploySiteFromUrl(s.ctx, p.id, { url: 'https://cdn.example/site.tar.gz' }, 'mcp');
  await s.queue.idle();
  assert.equal(fromGz.release.fileCount, 3);

  const wrapped = await s.deploys.deploySiteFromUrl(s.ctx, p.id, { url: 'https://cdn.example/wrapped.zip' }, 'api');
  assert.equal(wrapped.release.fileCount, 1);
});

test('the API and MCP deploy a site from a URL with deploy auth', async (t) => {
  const zip = makeZip(SITE_ZIP);
  const s = setup(t, { downloadBundle: async () => zip });
  const config = loadConfig({ PUBLIC_URL: ORIGIN, STACK_ROOT: s.stackRoot, BASE_DOMAIN: 'localhost', MASTER_KEY: generateMasterKey() });
  const app = createApp({ config, db: s.db, services: s, oidc: null });
  const read = s.tokens.create(s.ctx, { name: 'read', scope: 'read' }).token;
  const deploy = s.tokens.create(s.ctx, { name: 'deploy', scope: 'deploy' }).token;
  s.projects.create(s.ctx, { kind: 'static', name: 'site' });

  const denied = await app.request('/api/projects/site/releases/from-url', {
    method: 'POST', headers: { authorization: `Bearer ${read}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://cdn.example/site.zip' }),
  });
  assert.equal(denied.status, 403);

  const res = await app.request('/api/projects/site/releases/from-url', {
    method: 'POST', headers: { authorization: `Bearer ${deploy}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://cdn.example/site.zip' }),
  });
  assert.equal(res.status, 202);
  const out = await res.json() as { deploy: { id: number; status: string }; release: { digest: string; fileCount: number } };
  assert.equal(out.release.fileCount, 3);
  await s.queue.idle();
  assert.equal(s.deploys.get(out.deploy.id).status, 'healthy');

  const missing = await app.request('/api/projects/site/releases/from-url', {
    method: 'POST', headers: { authorization: `Bearer ${deploy}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);
});

test('MCP deploy_site_from_url returns the same shape as upload_site', async (t) => {
  const zip = makeZip(SITE_ZIP);
  const s = setup(t, { downloadBundle: async () => zip });
  const config = loadConfig({ PUBLIC_URL: ORIGIN, STACK_ROOT: s.stackRoot, BASE_DOMAIN: 'localhost', MASTER_KEY: generateMasterKey() });
  const app = createApp({ config, db: s.db, services: s, oidc: null });
  const token = s.tokens.create(s.ctx, { name: 'deploy', scope: 'deploy' }).token;
  s.projects.create(s.ctx, { kind: 'static', name: 'site' });
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (url, init) => app.request(String(url), init),
  }));
  t.after(() => client.close());
  const r = await client.callTool({ name: 'deploy_site_from_url', arguments: { project: 'site', url: 'https://cdn.example/site.zip' } }) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(r.isError, undefined);
  const out = JSON.parse(r.content[0]!.text) as { release: { digest: string; fileCount: number }; deployId: number; status: string };
  assert.equal(out.release.fileCount, 3);
  assert.equal(out.status, 'queued');
  await s.queue.idle();
  assert.equal(s.deploys.get(out.deployId).status, 'healthy');
  assert.equal(s.deploys.get(out.deployId).trigger, 'mcp');
});

test('the API refuses a bundle URL that points at a private host', async (t) => {
  const s = setup(t);
  const config = loadConfig({ PUBLIC_URL: ORIGIN, STACK_ROOT: s.stackRoot, BASE_DOMAIN: 'localhost', MASTER_KEY: generateMasterKey() });
  const app = createApp({ config, db: s.db, services: s, oidc: null });
  const deploy = s.tokens.create(s.ctx, { name: 'deploy', scope: 'deploy' }).token;
  s.projects.create(s.ctx, { kind: 'static', name: 'site' });
  const res = await app.request('/api/projects/site/releases/from-url', {
    method: 'POST', headers: { authorization: `Bearer ${deploy}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://127.0.0.1/site.zip' }),
  });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { message: string } }).error.message, 'That host is not allowed');
});
