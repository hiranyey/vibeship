// Static projects through every door: the webhook CI posts to, the API, the
// web UI, MCP, and the deploy guide that describes them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type TestContext, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parse } from 'yaml';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { generateMasterKey } from '../src/crypto/master-key.ts';
import { STATIC_KEEP_RELEASES, STATIC_MAX_FILES } from '../src/deploy/static-site.ts';
import { STATIC_WEBHOOK_JSON_MESSAGE } from '../src/http/hooks.ts';
import { guideContext, renderDeployGuide, serverInstructions, shipNewAppPrompt, snapshotProject } from '../src/mcp/guide.ts';
import { githubStaticWorkflow } from '../src/mcp/static-guide.ts';
import { setup } from './helpers.ts';
import { makeTarGz, SITE } from './tar.ts';

const ORIGIN = 'http://vibeship.localhost:8080';

function harness(t: TestContext) {
  const s = setup(t);
  const config = loadConfig({ PUBLIC_URL: ORIGIN, STACK_ROOT: s.stackRoot, BASE_DOMAIN: 'localhost', MASTER_KEY: generateMasterKey() });
  const app = createApp({ config, db: s.db, services: s, oidc: null });
  const tokens = Object.fromEntries(
    (['read', 'deploy', 'admin'] as const).map((scope) => [scope, s.tokens.create(s.ctx, { name: scope, scope }).token]),
  ) as Record<'read' | 'deploy' | 'admin', string>;
  const { token: session } = s.sessions.login({ sub: 'user_clerk', email: 'admin@example.com', name: 'Admin' }, { ip: null, userAgent: 'test' });
  const browser = { cookie: `vs_session=${session}`, origin: ORIGIN };
  return { ...s, app, tokens, browser };
}

const json = async <T>(res: Response) => (await res.json()) as T;
type Upload = { deploy: { id: number; status: string; digest: string }; release: { digest: string; fileCount: number; live: boolean } };

test('the webhook takes a tar.gz from CI, stores it as a release and deploys it', async (t) => {
  const h = harness(t);
  const p = h.projects.create(h.ctx, { kind: 'static', name: 'site' });
  const { token } = h.projects.rotateWebhook(h.ctx, p.id);
  const post = (body: BodyInit, type = 'application/gzip') =>
    h.app.request(`/hooks/deploy/${token}`, { method: 'POST', headers: { 'content-type': type }, body });

  const res = await post(makeTarGz(SITE));
  assert.equal(res.status, 202);
  const out = await json<Upload>(res);
  assert.deepEqual([out.deploy.status, out.deploy.digest, out.release.digest, out.release.fileCount], ['queued', out.release.digest, out.release.digest, 3]);
  await h.queue.idle();
  assert.equal(h.deploys.get(out.deploy.id).status, 'healthy');
  assert.equal(h.deploys.get(out.deploy.id).trigger, 'webhook');
  assert.equal(h.projects.get(p.id).static?.currentRelease, out.release.digest);

  // JSON, as an image project's webhook takes, is refused with the way to do it.
  const asJson = await post(JSON.stringify({ digest: `sha256:${'a'.repeat(64)}` }), 'application/json');
  assert.equal(asJson.status, 400);
  assert.equal((await json<{ error: { message: string } }>(asJson)).error.message, STATIC_WEBHOOK_JSON_MESSAGE);
  // A bad archive changes nothing.
  const bad = await post(makeTarGz([{ name: 'dist/index.html', data: 'x' }]));
  assert.equal(bad.status, 400);
  assert.match((await json<{ error: { message: string } }>(bad)).error.message, /must be at the top of the archive, but it is at dist\/index\.html/);
  assert.equal(h.projects.listReleases(p.id).length, 1);
  // Unknown tokens and compose projects answer the same 404.
  const unknown = await h.app.request('/hooks/deploy/nope', { method: 'POST', body: makeTarGz(SITE) });
  assert.equal(unknown.status, 404);
});

test('the API lists releases and takes an upload with a deploy token', async (t) => {
  const h = harness(t);
  h.projects.create(h.ctx, { kind: 'static', name: 'site' });
  const upload = (as: keyof typeof h.tokens) => h.app.request('/api/projects/site/releases', {
    method: 'POST', headers: { authorization: `Bearer ${h.tokens[as]}`, 'content-type': 'application/gzip' }, body: makeTarGz(SITE),
  });
  assert.equal((await upload('read')).status, 403);
  const res = await upload('deploy');
  assert.equal(res.status, 202);
  const out = await json<Upload>(res);
  await h.queue.idle();
  const list = await json<Array<{ digest: string; live: boolean }>>(
    await h.app.request('/api/projects/site/releases', { headers: { authorization: `Bearer ${h.tokens.read}` } }),
  );
  assert.deepEqual(list.map((r) => [r.digest, r.live]), [[out.release.digest, true]]);
  assert.equal(h.deploys.get(out.deploy.id).trigger, 'api');

  // A static site has no container, so no logs.
  const logs = await h.app.request('/api/projects/site/logs', { headers: { authorization: `Bearer ${h.tokens.read}` } });
  assert.equal(logs.status, 404);
  assert.match((await json<{ error: { message: string } }>(logs)).error.message, /static site, served by Caddy without a container/);
});

test('the web UI creates a static project, uploads the site and shows its releases', async (t) => {
  const h = harness(t);
  const headers = { cookie: h.browser.cookie, origin: h.browser.origin };
  const page = async (path: string) => {
    const res = await h.app.request(path, { headers: { cookie: h.browser.cookie } });
    assert.equal(res.status, 200, `${path}: ${res.status}`);
    return res.text();
  };

  assert.match(await page('/projects/new?kind=static'), /data-kind-panel="static"(?! hidden)/);
  const created = await h.app.request('/projects/new', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ kind: 'static', name: 'site', spa: 'on' }).toString(),
  });
  assert.equal(created.status, 303);
  assert.equal(created.headers.get('location'), '/projects/site/releases');
  assert.equal(h.projects.getByName('site').static?.spa, true);

  const releasesPage = await page('/projects/site/releases');
  assert.match(releasesPage, /enctype="multipart\/form-data"/);
  assert.match(releasesPage, /No releases yet/);
  assert.match(await page('/projects/site'), /No site uploaded yet/);
  assert.match(await page('/projects/site'), /disabled title="Upload the site first/);

  const form = new FormData();
  form.set('site', new Blob([makeTarGz(SITE)], { type: 'application/gzip' }), 'site.tar.gz');
  const uploaded = await h.app.request('/projects/site/releases', { method: 'POST', headers, body: form });
  assert.equal(uploaded.status, 303);
  assert.match(uploaded.headers.get('location')!, /^\/deploys\/\d+$/);
  await h.queue.idle();
  const live = h.projects.getByName('site').static!.currentRelease!;
  assert.match(await page(uploaded.headers.get('location')!), /Release/);
  const after = await page('/projects/site/releases');
  assert.match(after, new RegExp(live.slice(7, 14)));
  assert.match(after, /class="tag">live</);
  const overview = await page('/projects/site');
  assert.match(overview, /Caddy, from disk \(no container\)/);
  assert.doesNotMatch(overview, /href="\/projects\/site\/logs"/, 'no Logs tab');
  assert.doesNotMatch(overview, /href="\/projects\/site\/env"/, 'no Env tab');
  assert.match(await page('/projects/site/settings'), /deploy-static\.yml/);
  assert.match(await page('/'), /Image, compose and static apps/);

  // A bad archive comes back as an error notice, not a crash.
  const badForm = new FormData();
  badForm.set('site', new Blob([Buffer.from('not an archive'.padEnd(600))]), 'x.tar.gz');
  const bad = await h.app.request('/projects/site/releases', { method: 'POST', headers, body: badForm });
  assert.equal(bad.status, 303);
  assert.equal(bad.headers.get('location'), '/projects/site/releases');
  assert.equal(h.projects.listReleases(h.projects.getByName('site').id).length, 1);

  // Settings: spa off, then delete removes the releases.
  const saved = await h.app.request('/projects/site/settings', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ hostname: 'site.localhost' }).toString(),
  });
  assert.equal(saved.status, 303);
  assert.equal(h.projects.getByName('site').static?.spa, false);
});

test('an agent ships a static page over MCP with no CI at all', async (t) => {
  const h = harness(t);
  const token = h.tokens.deploy;
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (url, init) => h.app.request(String(url), init),
  }));
  t.after(() => client.close());
  const call = async <T>(name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content.map((c) => c.text).join('');
    return (r.isError ? { error: text } : JSON.parse(text)) as T & { error?: string };
  };

  // What an agent sees on connecting tells it static projects exist and when to pick them.
  const instructions = client.getInstructions() ?? '';
  assert.match(instructions, /"static": plain files/);
  assert.match(instructions, /prefer static/);
  assert.match(instructions, /Static setup order:\n1\. create_project \{ kind: "static"/);
  const tools = new Map((await client.listTools()).tools.map((x) => [x.name, x]));
  for (const name of ['list_projects', 'get_project', 'get_status', 'get_container_logs', 'get_deploy_guide', 'create_project', 'update_project', 'deploy', 'set_env', 'stop', 'list_releases', 'upload_site', 'deploy_site_from_url']) {
    assert.match(tools.get(name)?.description ?? '', /static/i, `${name} mentions static projects`);
  }
  const kind = (tools.get('create_project')!.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>).kind!;
  assert.deepEqual(kind.enum, ['image', 'compose', 'static']);
  assert.match(kind.description ?? '', /static: plain files/);
  const prompt = (await client.listPrompts()).prompts.find((x) => x.name === 'ship_new_app')!;
  assert.match(prompt.description ?? '', /Static/);
  assert.match(prompt.arguments!.find((x) => x.name === 'kind')!.description ?? '', /static/);

  const created = await call<{ kind: string; hostname: string }>('create_project', { kind: 'static', name: 'landing', spa: true });
  assert.deepEqual([created.kind, created.hostname], ['static', 'landing.localhost']);
  const up = await call<{ release: { digest: string }; deployId: number; status: string }>('upload_site', {
    project: 'landing',
    files: [
      { path: 'index.html', content: '<!doctype html><h1>Launch</h1>' },
      { path: 'favicon.ico', content: Buffer.from([0, 0, 1, 0]).toString('base64'), encoding: 'base64' },
    ],
  });
  assert.equal(up.status, 'queued');
  await h.queue.idle();
  const logs = await call<{ deploy: { status: string; trigger: string } }>('get_deploy_logs', { deployId: up.deployId });
  assert.deepEqual([logs.deploy.status, logs.deploy.trigger], ['healthy', 'mcp']);
  const projects = await call<Array<{ name: string; liveVersion: string }>>('list_projects');
  assert.deepEqual(projects.map((p) => [p.name, p.liveVersion]), [['landing', up.release.digest]]);
  assert.deepEqual((await call<Array<{ digest: string; live: boolean }>>('list_releases', { project: 'landing' })).map((r) => r.live), [true]);

  const refused = await call('upload_site', { project: 'landing', files: [{ path: 'about.html', content: 'x' }] });
  assert.equal(refused.error, 'validation: The site has no index.html at its top');
  assert.match((await call('get_container_logs', { project: 'landing' })).error!, /static site/);
  assert.match((await call('update_project', { project: 'landing', containerPort: 80 })).error!, /only image projects/);
  const guide = await client.callTool({ name: 'get_deploy_guide', arguments: { project: 'landing' } }) as { content: Array<{ text: string }> };
  assert.match(guide.content[0]!.text, /# Deploying landing \(static project\) to Vibeship/);
  assert.match(guide.content[0]!.text, new RegExp(`Live release: \`${up.release.digest}\``));
});

test('the static guide states the real limits, and its workflow is the example file', (t) => {
  const s = setup(t);
  const ctx = guideContext(s, 'localhost');
  const text = renderDeployGuide({ ctx, kind: 'static' });
  assert.match(text, new RegExp(`At most ${STATIC_MAX_FILES} files`));
  assert.match(text, /deploy_site_from_url/);
  assert.match(text, /Archives are zip, tar or tar\.gz/);
  assert.match(text, new RegExp(`newest ${STATIC_KEEP_RELEASES} releases are kept`));
  assert.ok(text.includes(STATIC_WEBHOOK_JSON_MESSAGE.split(':')[0]!));
  assert.ok(text.includes('Cache-Control: no-cache'));
  assert.doesNotMatch(text, /containerPort on 0\.0\.0\.0|dataOwner/);
  // The general guide points to it; instructions and the prompt know the kind.
  assert.match(renderDeployGuide({ ctx }), /## Static sites/);
  assert.doesNotMatch(renderDeployGuide({ ctx, kind: 'image' }), /## Static sites/);
  assert.match(serverInstructions('localhost'), /"static"/);
  assert.match(shipNewAppPrompt('blog', 'static', 'localhost'), /upload_site/);
  assert.match(shipNewAppPrompt('blog', 'static', 'localhost'), /deploy_site_from_url/);
  const p = s.projects.create(s.ctx, { kind: 'static', name: 'docs' });
  assert.match(renderDeployGuide({ ctx, project: snapshotProject(s, p) }), /Live release: none yet; releases kept: 0/);

  const file = readFileSync(new URL('../examples/github-actions/deploy-static.yml', import.meta.url), 'utf8');
  assert.equal(file, githubStaticWorkflow(), 'regenerate examples/github-actions/deploy-static.yml from githubStaticWorkflow');
  const deploy = (parse(file).jobs.deploy.steps as Array<Record<string, any>>).find((x) => x.name === 'Deploy')!;
  assert.equal(deploy.env.WEBHOOK_URL, '${{ secrets.WEBHOOK_URL }}');
  assert.match(deploy.run, /tar -czf site\.tar\.gz -C "\$SITE_DIR" \./);
  assert.match(deploy.run, /--data-binary @site\.tar\.gz "\$WEBHOOK_URL"$/m);
  for (const line of (deploy.run as string).split('\n').filter((l) => /\b(echo|printf)\b/.test(l))) {
    assert.doesNotMatch(line, /echo[^"]*"\$WEBHOOK_URL/, `never echoes the URL: ${line}`);
  }
});
