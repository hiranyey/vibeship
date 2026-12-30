import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parse } from 'yaml';
import { routeJson } from '../src/caddy/client.ts';
import { CADDY_STATIC_ROOT, STATIC_DIR } from '../src/deploy/layout.ts';
import { recoverInterruptedDeploys } from '../src/deploy/recovery.ts';
import {
  cleanSitePath, readSiteArchive, siteDigest, siteFromFiles, STATIC_KEEP_RELEASES, StaticReleases,
} from '../src/deploy/static-site.ts';
import { AppError } from '../src/errors.ts';
import { imageProject, setup, tempDir } from './helpers.ts';
import { makeTar, makeTarGz, SITE } from './tar.ts';

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof AppError, `expected an AppError, got ${String(err)}`);
    assert.equal(err.code, 'validation');
    return err.message;
  }
  assert.fail('expected a refusal');
};

const paths = (files: Array<{ path: string }>) => files.map((f) => f.path).sort();

/** A static project with one uploaded, live release. */
async function live(t: TestContext, opts: { spa?: boolean } = {}) {
  const s = setup(t);
  const project = s.projects.create(s.ctx, { kind: 'static', name: 'site', ...(opts.spa ? { spa: true } : {}) });
  const first = s.deploys.uploadSite(s.ctx, project.id, readSiteArchive(makeTarGz(SITE)), 'ui');
  await s.queue.idle();
  assert.equal(s.deploys.get(first.deploy.id).status, 'healthy', s.deploys.logs(first.deploy.id).map((l) => l.line).join('\n'));
  return { ...s, project, first };
}

const version = (n: number) => [
  { name: 'index.html', data: `<h1>v${n}</h1>` },
  { name: 'app.js', data: `console.log(${n})` },
];

// Reading archives

test('a tar.gz or plain tar of the site is read into its files', () => {
  const files = readSiteArchive(makeTarGz(SITE));
  assert.deepEqual(paths(files), ['404.html', 'css/site.css', 'index.html']);
  assert.equal(files.find((f) => f.path === 'index.html')!.data.toString(), '<!doctype html><h1>Hello</h1>');
  assert.deepEqual(paths(readSiteArchive(makeTar(SITE))), ['404.html', 'css/site.css', 'index.html']);
});

test('long paths from pax headers are kept whole', () => {
  const long = `${'deep/'.repeat(30)}page.html`;
  const files = readSiteArchive(makeTarGz([{ name: 'index.html', data: 'x' }, { name: long, data: 'y', pax: true }]));
  assert.ok(paths(files).includes(long));
});

test('an archive made by the system tar is read, as CI would make it', (t) => {
  try {
    execFileSync('tar', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('no tar on this machine');
    return;
  }
  const dir = tempDir(t);
  mkdirSync(join(dir, 'dist', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'index.html'), '<h1>built</h1>');
  writeFileSync(join(dir, 'dist', 'assets', `${'x'.repeat(120)}.js`), 'js');
  execFileSync('tar', ['-czf', join(dir, 'site.tar.gz'), '-C', join(dir, 'dist'), '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const files = readSiteArchive(readFileSync(join(dir, 'site.tar.gz')));
  assert.deepEqual(paths(files), [`assets/${'x'.repeat(120)}.js`, 'index.html']);

  // The common mistake: archiving the folder instead of its contents.
  execFileSync('tar', ['-czf', join(dir, 'wrong.tar.gz'), '-C', dir, 'dist'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  assert.equal(refusal(() => readSiteArchive(readFileSync(join(dir, 'wrong.tar.gz')))),
    'index.html must be at the top of the archive, but it is at dist/index.html. Archive the folder\'s contents: tar -czf site.tar.gz -C dist .');

  // Symlinks made by tar are refused.
  symlinkSync('/etc/passwd', join(dir, 'dist', 'passwd'));
  execFileSync('tar', ['-czf', join(dir, 'link.tar.gz'), '-C', join(dir, 'dist'), '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  assert.match(refusal(() => readSiteArchive(readFileSync(join(dir, 'link.tar.gz')))), /passwd is a symlink; a site may hold only files and folders/);
});

test('links, devices and paths that leave the site are refused', () => {
  const site = (extra: Parameters<typeof makeTarGz>[0]) => () => readSiteArchive(makeTarGz([{ name: 'index.html', data: 'x' }, ...extra]));
  assert.equal(refusal(site([{ name: 'evil', type: '2', linkname: '/etc/caddy/certs/origin.key' }])), 'evil is a symlink; a site may hold only files and folders');
  assert.equal(refusal(site([{ name: 'hard', type: '1', linkname: 'index.html' }])), 'hard is a hard link; a site may hold only files and folders');
  assert.equal(refusal(site([{ name: 'dev', type: '3' }])), 'dev is a character device; a site may hold only files and folders');
  assert.equal(refusal(site([{ name: '../escape.html', data: 'x' }])), '../escape.html: .. is not allowed in paths');
  assert.equal(refusal(site([{ name: 'a/../../b', data: 'x' }])), 'a/../../b: .. is not allowed in paths');
  assert.match(refusal(site([{ name: '/etc/cron.d/x', data: 'x' }])), /^\/etc\/cron\.d\/x: absolute paths are not allowed/);
  assert.match(refusal(site([{ name: 'bad\u0001name', data: 'x' }])), /control characters/);
  assert.equal(refusal(site([{ name: 'a', data: 'x' }, { name: 'a/b', data: 'y' }])), 'a is both a file and the folder of a/b');
});

test('anything that is not a usable tar archive is refused with a reason', () => {
  assert.match(refusal(() => readSiteArchive(Buffer.alloc(0))), /^The archive is empty/);
  assert.match(refusal(() => readSiteArchive(Buffer.from('PK\u0003\u0004rest-of-zip'))), /zip|truncated|corrupt|not a zip/i);
  assert.equal(refusal(() => readSiteArchive(Buffer.from('<html>not an archive</html>'.padEnd(1024)))), 'The body is not a zip, tar or tar.gz archive');
  assert.match(refusal(() => readSiteArchive(Buffer.from([0x1f, 0x8b, 1, 2, 3]))), /^The archive is not valid gzip/);
  assert.equal(refusal(() => readSiteArchive(makeTar(SITE).subarray(0, 700))), 'The archive is truncated');
  assert.equal(refusal(() => readSiteArchive(makeTarGz([{ name: 'about.html', data: 'x' }]))), 'The site has no index.html at its top');
  assert.equal(refusal(() => readSiteArchive(gzipSync(Buffer.alloc(1024)))), 'The archive has no files');
});

test('cleanSitePath keeps relative paths and drops ./ and empty parts', () => {
  assert.equal(cleanSitePath('./a//b/./c.html'), 'a/b/c.html');
  assert.equal(cleanSitePath('./'), null);
  assert.equal(cleanSitePath('.'), null);
});

test('the release digest depends only on paths and contents', () => {
  const a = siteFromFiles([{ path: 'index.html', content: 'hi' }, { path: 'b.css', content: 'b' }]);
  const b = siteFromFiles([{ path: 'b.css', content: 'b' }, { path: './index.html', content: 'hi' }]);
  assert.equal(siteDigest(a), siteDigest(b));
  assert.match(siteDigest(a), /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(siteDigest(a), siteDigest(siteFromFiles([{ path: 'index.html', content: 'hi!' }, { path: 'b.css', content: 'b' }])));
  // A tar of the same files, with any timestamps, is the same release.
  assert.equal(siteDigest(readSiteArchive(makeTarGz([{ name: 'index.html', data: 'hi' }, { name: 'b.css', data: 'b' }]))), siteDigest(a));
});

test('files sent over MCP: text or base64, checked like an archive', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const files = siteFromFiles([{ path: 'index.html', content: '<h1>x</h1>' }, { path: 'img/logo.png', content: png.toString('base64'), encoding: 'base64' }]);
  assert.deepEqual(files.find((f) => f.path === 'img/logo.png')!.data, png);
  assert.equal(refusal(() => siteFromFiles([{ path: 'index.html', content: 'x' }, { path: 'index.html', content: 'y' }])), 'index.html appears twice');
  assert.equal(refusal(() => siteFromFiles([{ path: 'index.html', content: 'x' }, { path: 'a.png', content: 'not base64!', encoding: 'base64' }])), 'a.png: content is not valid base64');
  assert.equal(refusal(() => siteFromFiles([{ path: './', content: 'x' }])), '"./" is not a file path');
});

// Release folders

test('a release is written once, complete, with plain files and folders', (t) => {
  const root = tempDir(t);
  const releases = new StaticReleases({ stackRoot: root });
  const files = readSiteArchive(makeTarGz(SITE));
  const digest = siteDigest(files);
  assert.equal(releases.write('site', digest, files), true);
  const dir = join(root, '_static', 'site', digest.slice(7));
  assert.equal(releases.releaseDir('site', digest), dir);
  assert.equal(readFileSync(join(dir, 'css', 'site.css'), 'utf8'), 'h1 { color: teal; }');
  assert.equal(statSync(join(dir, 'index.html')).mode & 0o777 & ~0o022, 0o644);
  assert.equal(releases.has('site', digest), true);
  // Writing the same release again leaves it alone.
  assert.equal(releases.write('site', digest, files), false);
  assert.equal(StaticReleases.caddyRoot('site', digest), `/srv/static/site/${digest.slice(7)}`);
});

// Projects and deploys

test('creating a static project: no container settings, a route row labelled static', (t) => {
  const s = setup(t);
  const p = s.projects.create(s.ctx, { kind: 'static', name: 'site', spa: true });
  assert.deepEqual([p.kind, p.hostname, p.upstream, p.image, p.compose], ['static', 'site.localhost', 'static:site', null, null]);
  assert.deepEqual(p.static, { spa: true, currentRelease: null });
  assert.equal(p.hasWebhook, false);
  assert.match(refusal(() => s.projects.create(s.ctx, { kind: 'static', name: 'other', imageRef: 'nginx:1', containerPort: 80 })), /imageRef|containerPort|Unrecognized/);
  // Nothing to deploy until a site is uploaded.
  assert.equal(refusal(() => s.deploys.request(s.ctx, p.id, {}, 'ui')), 'site has no uploaded site yet; upload one first');
});

test('an upload stores a release, deploys it without Docker, and serves its folder', async (t) => {
  const s = await live(t, { spa: true });
  const p = s.projects.get(s.project.id);
  const digest = s.first.release.digest;
  assert.deepEqual([p.status, p.static?.currentRelease], ['running', digest]);
  assert.deepEqual({ ...s.first.release, createdAt: '' }, { digest, fileCount: 3, sizeBytes: 65, createdBy: `user:${s.userId}`, createdAt: '', live: false }, 'not live until its deploy runs');
  assert.deepEqual(s.fakeDocker.calls, [], 'a static deploy never touches Docker');
  assert.deepEqual([...s.fakeCaddy.routes.values()], [{
    routeId: 1, hostname: 'site.localhost', upstream: 'static:site', files: { root: `/srv/static/site/${digest.slice(7)}`, spa: true },
  }]);
  assert.ok(existsSync(join(s.stackRoot, '_static', 'site', digest.slice(7), 'index.html')));
  assert.ok(!existsSync(join(s.stackRoot, 'site')), 'no project folder: nothing to write there');

  const log = s.deploys.logs(s.first.deploy.id).map((l) => l.line);
  assert.ok(log.includes(`Release ${digest}: 3 files, 65 B, with index.html`), log.join('\n'));
  assert.ok(log.includes(`Serving site.localhost from the files of ${digest}`), log.join('\n'));
  assert.equal((await s.deploys.status(p.id)).liveVersion, digest);
  assert.deepEqual(s.deploys.drift(p.id), { files: [], pendingChanges: false });
  assert.deepEqual(s.audit.list().map((e) => e.action).filter((a) => a !== 'project.create'), ['deploy.request', 'release.upload']);
});

test('a new upload goes live, an earlier release can be put back, and the same files are the same release', async (t) => {
  const s = await live(t);
  const v1 = s.first.release.digest;
  const second = s.deploys.uploadSite(s.ctx, s.project.id, readSiteArchive(makeTarGz(version(2))), 'webhook');
  await s.queue.idle();
  const v2 = second.release.digest;
  assert.equal(s.projects.get(s.project.id).static?.currentRelease, v2);
  assert.deepEqual(s.projects.listReleases(s.project.id).map((r) => [r.digest, r.live]), [[v2, true], [v1, false]]);

  const back = s.deploys.request(s.ctx, s.project.id, { digest: v1 }, 'ui');
  await s.queue.idle();
  assert.equal(s.deploys.get(back.id).status, 'healthy');
  assert.equal(s.projects.get(s.project.id).static?.currentRelease, v1);
  assert.equal([...s.fakeCaddy.routes.values()][0]!.files!.root, `/srv/static/site/${v1.slice(7)}`);

  // Uploading v2 again makes it the newest, so a plain deploy picks it.
  assert.equal(s.deploys.uploadSite(s.ctx, s.project.id, readSiteArchive(makeTarGz(version(2))), 'ui').release.digest, v2);
  await s.queue.idle();
  assert.equal(s.projects.listReleases(s.project.id).length, 2);
  const plain = s.deploys.request(s.ctx, s.project.id, {}, 'ui');
  assert.equal(plain.digest, v2);

  const unknown = `sha256:${'c'.repeat(64)}`;
  assert.throws(() => s.deploys.request(s.ctx, s.project.id, { digest: unknown }, 'ui'), (err: AppError) => err.code === 'not_found' && err.message === `site has no release ${unknown}; list_releases shows the ones kept`);
  assert.equal(refusal(() => s.deploys.request(s.ctx, s.project.id, { composeVersion: 1 }, 'ui')), 'composeVersion only applies to compose projects');
});

test(`only the newest ${STATIC_KEEP_RELEASES} releases are kept, plus the live one`, async (t) => {
  const s = await live(t);
  const v1 = s.first.release.digest;
  for (let n = 2; n <= STATIC_KEEP_RELEASES + 3; n++) {
    s.deploys.uploadSite(s.ctx, s.project.id, siteFromFiles([{ path: 'index.html', content: `v${n}` }]), 'ui');
    await s.queue.idle();
    // Put v1 back each time, so it stays live while newer uploads pile up.
    s.deploys.request(s.ctx, s.project.id, { digest: v1 }, 'ui');
    await s.queue.idle();
  }
  const kept = s.projects.listReleases(s.project.id);
  assert.equal(kept.length, STATIC_KEEP_RELEASES + 1);
  assert.ok(kept.some((r) => r.digest === v1 && r.live), 'the live release is never pruned');
  const onDisk = execFileSync('ls', [join(s.stackRoot, '_static', 'site')]).toString().trim().split('\n');
  assert.equal(onDisk.length, STATIC_KEEP_RELEASES + 1);
});

test('a release missing from disk fails its deploy and the live one keeps serving', async (t) => {
  const s = await live(t);
  const v1 = s.first.release.digest;
  const second = s.deploys.uploadSite(s.ctx, s.project.id, readSiteArchive(makeTarGz(version(2))), 'ui');
  await s.queue.idle();
  const back = s.deploys.request(s.ctx, s.project.id, { digest: v1 }, 'ui');
  await s.queue.idle();
  assert.equal(s.deploys.get(back.id).status, 'healthy');

  rmSync(s.releases.releaseDir('site', second.release.digest), { recursive: true });
  const broken = s.deploys.request(s.ctx, s.project.id, { digest: second.release.digest }, 'ui');
  await s.queue.idle();
  const d = s.deploys.get(broken.id);
  assert.equal(d.status, 'failed');
  assert.equal(d.failureReason, `release ${second.release.digest} is no longer on disk; upload the site again`);
  const p = s.projects.get(s.project.id);
  assert.deepEqual([p.status, p.static?.currentRelease], ['running', v1]);
  assert.equal([...s.fakeCaddy.routes.values()][0]!.files!.root, `/srv/static/site/${v1.slice(7)}`);
  assert.ok(s.deploys.logs(broken.id).some((l) => l.line === 'Nothing was changed; the running version, if any, keeps serving'));
});

test('stop drops the route and start brings it back, without Docker', async (t) => {
  const s = await live(t);
  await s.deploys.lifecycle(s.ctx, s.project.id, 'stop');
  assert.equal(s.projects.get(s.project.id).status, 'stopped');
  assert.equal(s.fakeCaddy.routes.size, 0);
  assert.deepEqual(s.routes.desired(), [], 'the route sync keeps a stopped site off');
  const started = await s.deploys.lifecycle(s.ctx, s.project.id, 'start');
  assert.deepEqual([started.status, started.containers], ['running', []]);
  assert.equal([...s.fakeCaddy.routes.values()][0]!.files!.spa, false);
  await s.deploys.lifecycle(s.ctx, s.project.id, 'restart');
  assert.deepEqual(s.fakeDocker.calls, []);

  const fresh = s.projects.create(s.ctx, { kind: 'static', name: 'fresh' });
  await assert.rejects(s.deploys.lifecycle(s.ctx, fresh.id, 'stop'), /fresh has not been deployed yet/);
});

test('settings: spa and hostname change the route; image-only settings are refused', async (t) => {
  const s = await live(t);
  const updated = s.projects.update(s.ctx, s.project.id, { spa: true, hostname: 'www.localhost' });
  assert.deepEqual([updated.static?.spa, updated.hostname], [true, 'www.localhost']);
  const [route] = s.routes.desired();
  assert.deepEqual([route!.hostname, route!.files!.spa], ['www.localhost', true]);
  assert.equal(refusal(() => s.projects.update(s.ctx, s.project.id, { containerPort: 80, healthPath: '/x' })),
    'containerPort, healthPath: only image projects have these settings; a static project has a hostname and spa');
  assert.equal(refusal(() => s.env.set(s.ctx, s.project.id, { set: { API_URL: { value: 'x' } } })),
    'site is a static site: nothing reads env vars at runtime, so bake configuration into the build');
  assert.deepEqual(s.env.list(s.project.id), []);
  const image = s.projects.create(s.ctx, imageProject());
  assert.equal(refusal(() => s.projects.update(s.ctx, image.id, { spa: true })), 'spa: only static projects have it');
  assert.equal(refusal(() => s.deploys.uploadSite(s.ctx, image.id, siteFromFiles([{ path: 'index.html', content: 'x' }]), 'ui')),
    'hello is an image project; only static projects take site uploads');
});

test('deleting a static project removes its route, rows and every release', async (t) => {
  const s = await live(t);
  await s.deploys.removeProject(s.ctx, s.project.id);
  assert.equal(s.fakeCaddy.routes.size, 0);
  assert.ok(!existsSync(join(s.stackRoot, '_static', 'site')));
  assert.equal(s.db.get<{ n: number }>('SELECT count(*) AS n FROM static_releases')!.n, 0);
  assert.equal(s.db.get<{ n: number }>('SELECT count(*) AS n FROM static_sources')!.n, 0);
});

test('after a restart, an interrupted static deploy needs no recovery if a release is live', async (t) => {
  const s = await live(t);
  const fresh = s.projects.create(s.ctx, { kind: 'static', name: 'fresh' });
  for (const id of [s.project.id, fresh.id]) {
    s.db.run(`INSERT INTO deploys (project_id, trigger, digest, status, actor) VALUES (?, 'ui', ?, 'running', 'system')`, id, `sha256:${'d'.repeat(64)}`);
  }
  await recoverInterruptedDeploys({ db: s.db, docker: s.fakeDocker, audit: s.audit, files: s.files });
  assert.equal(s.projects.get(s.project.id).status, 'running');
  assert.equal(s.projects.get(fresh.id).status, 'failed');
  assert.equal(s.db.get<{ n: number }>(`SELECT count(*) AS n FROM deploys WHERE trigger = 'recovery'`)!.n, 0);
  assert.deepEqual(s.fakeDocker.calls, []);
});

// Caddy

test('a static route serves files, with an SPA fallback or the site\'s 404 page', () => {
  const root = '/srv/static/site/abc';
  const spa = routeJson({ routeId: 3, hostname: 'site.localhost', upstream: 'static:site', files: { root, spa: true } });
  const plain = routeJson({ routeId: 3, hostname: 'site.localhost', upstream: 'static:site', files: { root, spa: false } });
  assert.equal(spa['@id'], 'vs-route-3');
  const routes = (r: typeof spa) => (r.handle![0] as { handler: string; routes: Array<{ match?: unknown; handle: Array<Record<string, unknown>> }> }).routes;
  assert.equal(spa.handle![0]!.handler, 'subroute');
  assert.deepEqual(routes(spa)[0]!.handle[0], { handler: 'vars', root });
  assert.deepEqual(routes(spa)[1]!.match, [{ file: { try_files: ['{http.request.uri.path}', '{http.request.uri.path}/'] } }]);
  assert.deepEqual(routes(spa).at(-1)!.handle, [{ handler: 'rewrite', uri: '/index.html' }, { handler: 'file_server' }]);
  assert.deepEqual(routes(plain)[2]!.handle, [{ handler: 'rewrite', uri: '/404.html' }, { handler: 'file_server', status_code: 404 }]);
  assert.deepEqual(routes(plain).at(-1)!.handle, [{ handler: 'static_response', status_code: 404, body: 'Not found\n' }]);
  // Container routes are unchanged.
  assert.deepEqual(routeJson({ routeId: 1, hostname: 'a.localhost', upstream: 'a:80' }).handle, [{ handler: 'reverse_proxy', upstreams: [{ dial: 'a:80' }] }]);
});

test('Caddy mounts the static folder read-only where the routes expect it, in dev and production', () => {
  const volumes = (file: string) =>
    (parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).services.caddy.volumes as string[]);
  assert.ok(volumes('deploy/caddy/compose.yaml').includes(`../${STATIC_DIR}:${CADDY_STATIC_ROOT}:ro`));
  assert.ok(volumes('compose.dev.yaml').some((v) => v.endsWith(`}/${STATIC_DIR}:${CADDY_STATIC_ROOT}:ro`)));
  assert.match(readFileSync(new URL('../scripts/bootstrap.sh', import.meta.url), 'utf8'), new RegExp(`"\\$STACK_ROOT/${STATIC_DIR}"`));
});
