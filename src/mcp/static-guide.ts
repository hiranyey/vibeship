// The static-project part of the deploy guide. Like guide.ts, every limit,
// path and message comes from the code that enforces it.

import { STATIC_RESPONSE_HEADERS } from '../caddy/client.ts';
import { STATIC_DIR, STATIC_INDEX, STATIC_NOT_FOUND_PAGE } from '../deploy/layout.ts';
import { ROUTE_SYNC_INTERVAL_MS } from '../deploy/routes.ts';
import { STATIC_FETCH_MAX_REDIRECTS, STATIC_FETCH_TIMEOUT_MS } from '../deploy/fetch-bundle.ts';
import { STATIC_KEEP_RELEASES, STATIC_MAX_FILES, STATIC_UNPACKED_LIMIT_BYTES, STATIC_UPLOAD_LIMIT_BYTES, STATIC_ZIP_MAX_RATIO } from '../deploy/static-site.ts';
import { STATIC_WEBHOOK_JSON_MESSAGE } from '../http/hooks.ts';

/** The repository secret the static workflow reads. */
export const STATIC_CI_SECRET = 'WEBHOOK_URL';

/** The folder the example workflow archives: Vite's and most bundlers' default. */
export const STATIC_BUILD_DIR = 'dist';

/** A static project as the guide shows it: no secrets, only what is deployed. */
export type StaticSnapshot = {
  name: string;
  hostname: string;
  status: string;
  spa: boolean;
  currentRelease: string | null;
  releases: number;
  hasWebhook: boolean;
  lastDeploy: { id: number; status: string; trigger: string; digest: string | null; failureReason: string | null; finishedAt: string | null } | null;
};

const c = (s: string | number) => `\`${s}\``;
const mib = (bytes: number) => `${bytes / 1024 / 1024} MiB`;
/** A GitHub Actions `${{ … }}` expression, kept out of JS template interpolation. */
const gh = (expr: string) => `\${{ ${expr} }}`;

/** The short section the general (all kinds) guide carries. */
export function staticSummarySection(): string {
  return [
    '## Static sites',
    `- A third kind of project, ${c('static')}, is a folder of files (HTML, CSS, JS, images) that Caddy serves straight from disk: no image, registry, container, health check or env vars, and nothing running while nobody visits. Use it for sites with no server code, such as a Vite or Astro build, docs or a landing page.`,
    `- Create it with ${c('create_project { kind: "static", name, spa? }')}, then send the files: ${c('upload_site')} for a small site, ${c('deploy_site_from_url')} for a bundle over 1 MiB, or CI posts a ${c('.tar.gz')} to the project's webhook. Call ${c('get_deploy_guide { kind: "static" }')} for the details.`,
  ].join('\n');
}

/** The whole guide for static projects, or for one static project. */
export function renderStaticGuide(opts: { project?: StaticSnapshot; baseDomain: string; projectDir: (name: string) => string }): string {
  const p = opts.project;
  const name = p?.name ?? '<project>';
  const releaseDir = `<STACK_ROOT>/${STATIC_DIR}/${name}/<release>`;
  const sections = [
    `# ${p ? `Deploying ${p.name} (static project) to Vibeship` : 'Deploying to Vibeship (static projects)'}`,
    'Everything here is generated from the constants the deploy code uses. Webhook URLs and API tokens never appear in it.',
    ...(p ? [projectSection(p, opts.baseDomain)] : []),
    [
      '## How static projects work',
      `- **No container.** Caddy's file server serves the files of the live release from ${c(releaseDir)}. There is no image, registry, port, health path, data folder or memory limit, and the site uses no CPU or memory of its own while idle.`,
      `- **Create** with ${c(`create_project { kind: "static", name: "${name}" }`)}; add ${c('spa: true')} for a single-page app with client-side routing. The hostname defaults to ${c(`${name}.${opts.baseDomain}`)}. Image-only settings (${c('imageRef')}, ${c('containerPort')}, ${c('healthPath')}, …) are refused.`,
      `- **No server code and no env vars.** A static site is only files, so nothing can read env vars at runtime: bake configuration into the build instead (e.g. ${c('VITE_*')} variables at build time). Anything a browser downloads is public, so never put secrets in the site.`,
      '- **Releases.** Every upload becomes a release whose digest (`sha256:…`) is a hash of each file\'s path and content, so uploading the same files again gives the same release, whatever the archive timestamps. Each release is written once to its own folder and never changed.',
      `- **Deploying** checks that the release is on disk with its ${c(STATIC_INDEX)}, then switches the Caddy route to its folder in one step: a visitor gets the old site or the new one, never a mix. A failed deploy changes nothing, so the live release keeps serving. A deploy takes about a second.`,
      `- **Going back.** The newest ${STATIC_KEEP_RELEASES} releases are kept, plus the live one; older ones are deleted when a new one is uploaded. ${c('list_releases')} shows them, and ${c('deploy { digest: "sha256:…" }')} puts one live again. ${c('deploy')} without a digest deploys the newest upload.`,
      '- **`stop`** removes the route, so the hostname answers 404; **`start`** brings it back; **`restart`** sends the route to Caddy again. **`delete_project`** removes the route, the rows and every release.',
    ].join('\n'),
    [
      '## What a site may contain',
      `- ${c(STATIC_INDEX)} at the top of the site (not inside a ${c(`${STATIC_BUILD_DIR}/`)} folder), or the upload is refused. ${c('deploy_site_from_url')} strips a single wrapping folder automatically, or a folder named with ${c('subdir')}.`,
      '- Only regular files and folders. Symlinks, hard links, devices and FIFOs are refused, so nothing in a release can point outside it. Paths are relative: absolute paths and `..` are refused, as are control characters.',
      `- At most ${STATIC_MAX_FILES} files and ${mib(STATIC_UNPACKED_LIMIT_BYTES)} unpacked; an archive upload may be ${mib(STATIC_UPLOAD_LIMIT_BYTES)} compressed. Archives are zip, tar or tar.gz, detected from the file content.`,
    ].join('\n'),
    [
      '## How requests are served',
      '- A path that is a file is served as it is, with its content type from the extension.',
      `- A path that is a folder redirects to the same path with a trailing slash, which serves that folder's ${c(STATIC_INDEX)}. So ${c('/docs')} serves ${c('docs/index.html')}.`,
      `- Anything else: with ${c('spa: true')}, ${c(`/${STATIC_INDEX}`)} with status 200, so the app's router can handle it. Otherwise the site's own ${c(`/${STATIC_NOT_FOUND_PAGE}`)} with status 404 if it has one, or a plain 404.`,
      `- Every response has ${Object.entries(STATIC_RESPONSE_HEADERS).map(([k, v]) => c(`${k}: ${v.join(', ')}`)).join(' and ')}: browsers and Cloudflare keep a copy but check its ETag on each use, so a new release shows at once and unchanged files cost a 304.`,
      `- ${c('update_project { spa }')} or a hostname change reaches Caddy within ${ROUTE_SYNC_INTERVAL_MS / 1000}s, without a deploy.`,
    ].join('\n'),
    uploadSection(name, p),
    [
      '## Troubleshooting',
      `- ${c(`${STATIC_INDEX} must be at the top of the archive, but it is at dist/${STATIC_INDEX}`)}: the archive holds the folder instead of its contents. Build it with ${c(`tar -czf site.tar.gz -C ${STATIC_BUILD_DIR} .`)}.`,
      `- ${c('<path> is a symlink; a site may hold only files and folders')}: copy the file the link points to instead, or build without symlinks.`,
      `- ${c('The body is not a zip, tar or tar.gz archive')}: send a zip, tar.gz or tar.`,
      `- ${c('That host is not allowed')}: ${c('deploy_site_from_url')} refused a URL that is not https, or that resolves to a private, loopback or link-local address.`,
      `- ${c(STATIC_WEBHOOK_JSON_MESSAGE.split(':')[0]!)}…: the webhook got JSON; a static project's webhook takes the archive itself as the body.`,
      `- ${c('release sha256:… is no longer on disk; upload the site again')}: the release was pruned (only the newest ${STATIC_KEEP_RELEASES} are kept), so upload it again.`,
      '- The page loads but assets 404: the site was built for a sub-path. Build it for the root (`base: "/"` in Vite).',
      '- Deep links 404 in a single-page app: set `spa: true` with `update_project`.',
    ].join('\n'),
  ];
  return `${sections.join('\n\n')}\n`;
}

function uploadSection(name: string, p?: StaticSnapshot): string {
  return [
    '## Uploading a site',
    `### Small sites: ${c('upload_site')} over MCP`,
    `- ${c(`upload_site { project: "${name}", files: [{ path: "index.html", content: "<!doctype html>…" }, { path: "logo.png", content: "<base64>", encoding: "base64" }] }`)} stores the files as a release and deploys it. Send every file of the site each time: a release is the whole site, not a patch.`,
    '- The MCP request is limited to 1 MiB in all, so use `deploy_site_from_url` or the webhook for anything larger.',
    `### Bundles over 1 MiB: ${c('deploy_site_from_url')}`,
    `- ${c(`deploy_site_from_url { project: "${name}", url: "https://example.com/site.zip" }`)} downloads the bundle, stores it as a release and deploys it. Pass ${c('subdir')} when ${c(STATIC_INDEX)} is inside a named folder, e.g. ${c('dist')}. A single top-level folder wrapping ${c(STATIC_INDEX)} is stripped automatically.`,
    `- The URL must be https (http only when the server sets ${c('STATIC_FETCH_ALLOW_HTTP')}). Private, loopback, link-local and metadata addresses are refused, including after redirects and DNS. At most ${STATIC_FETCH_MAX_REDIRECTS} redirects and ${STATIC_FETCH_TIMEOUT_MS / 1000}s. The download is capped at ${mib(STATIC_UPLOAD_LIMIT_BYTES)} compressed; unpacked size, file count and zip-bomb ratio (${STATIC_ZIP_MAX_RATIO}:1) match an uploaded archive.`,
    `- Same return as ${c('upload_site')}: ${c('release')} and ${c('deployId')}. ${c(`POST /api/projects/${name}/releases/from-url`)} with a deploy-scope token takes ${c('{ "url", "subdir?" }')} and answers like an archive upload.`,
    '### From CI: the webhook',
    `- ${c('rotate_webhook')} (admin scope) creates the project's webhook URL, or replaces it; an old URL stops working at once. **The URL is returned only once.** Store it as the ${c(STATIC_CI_SECRET)} repository secret and never print, log or commit it: anyone holding it can deploy the project.${p ? ` This project ${p.hasWebhook ? 'has a webhook already' : 'has no webhook yet'}.` : ''}`,
    `- CI builds the site, archives the build folder's contents and posts the archive as the request body: ${c(`tar -czf site.tar.gz -C ${STATIC_BUILD_DIR} .`)}, then ${c(`curl --fail-with-body -sS --data-binary @site.tar.gz -H "Content-Type: application/gzip" "$${STATIC_CI_SECRET}"`)}.`,
    '- **Responses:** `202 {"deploy":{"id","status":"queued","digest"},"release":{"digest","fileCount","sizeBytes",…}}`: the release is stored and its deploy queued; check it with `list_deploys`. `400` names what is wrong with the archive. `404 Unknown webhook` for a wrong or rotated URL.',
    `- No registry secrets are needed: only ${c(STATIC_CI_SECRET)}.`,
    '',
    '`.github/workflows/deploy.yml`:',
    '',
    '```yaml',
    githubStaticWorkflow().trimEnd(),
    '```',
    '### With an API token',
    `- ${c(`POST /api/projects/${name}/releases`)} with a deploy-scope token (${c('Authorization: Bearer <token>')}) takes the same archive body and answers the same way. ${c(`POST /api/projects/${name}/releases/from-url`)} takes ${c('{ "url", "subdir?" }')} and downloads the bundle. ${c(`GET /api/projects/${name}/releases`)} lists the releases.`,
  ].join('\n');
}

function projectSection(p: StaticSnapshot, baseDomain: string): string {
  return [
    `## This project: ${p.name}`,
    `- Kind: ${c('static')}; status: ${c(p.status)}`,
    `- Hostname: ${c(p.hostname)}${p.hostname === `${p.name}.${baseDomain}` ? ' (the default)' : ''}`,
    `- Single-page app: ${p.spa ? `yes, unknown paths serve /${STATIC_INDEX}` : `no, unknown paths serve /${STATIC_NOT_FOUND_PAGE} with status 404 if the site has one`}`,
    `- Live release: ${p.currentRelease ? c(p.currentRelease) : 'none yet'}; releases kept: ${p.releases}`,
    `- Webhook: ${p.hasWebhook ? 'exists (the URL is not shown; `rotate_webhook` replaces it with a new one)' : `none yet; create it with \`rotate_webhook\` (admin) and store the URL as the ${STATIC_CI_SECRET} repository secret`}`,
    `- Last deploy: ${p.lastDeploy ? `#${p.lastDeploy.id} ${c(p.lastDeploy.status)} (${p.lastDeploy.trigger}${p.lastDeploy.digest ? `, ${c(p.lastDeploy.digest)}` : ''}${p.lastDeploy.finishedAt ? `, finished ${p.lastDeploy.finishedAt}` : ''})${p.lastDeploy.failureReason ? `: ${c(p.lastDeploy.failureReason)}` : ''}` : 'none yet'}`,
  ].join('\n');
}

/**
 * The GitHub Actions workflow for a static project: build, archive the
 * build folder's contents and post it to the webhook without printing the
 * URL. `examples/github-actions/deploy-static.yml` is this (a test keeps
 * them equal).
 */
export function githubStaticWorkflow(): string {
  return `# Builds a static site and sends it to Vibeship, which stores it as a new
# release and serves it with Caddy: no image, registry or container. Copy it
# to .github/workflows/deploy.yml in the site's repository.
#
# Repository secret (Settings > Secrets and variables > Actions):
#   ${STATIC_CI_SECRET}  the URL rotate_webhook returned once. It is a secret:
#                anyone holding it can deploy the project, so never echo it.
#
# The webhook stores the release and queues its deploy, which switches the
# route in about a second. If the archive is refused (no index.html at its
# top, a symlink, too large), nothing changes and this step fails with the
# reason. Check the outcome with list_deploys or get_deploy_logs.
name: Deploy

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

# One deploy at a time; a newer push waits for the one in flight.
concurrency:
  group: deploy
  cancel-in-progress: false

env:
  # The folder the build writes, whose contents become the site.
  SITE_DIR: ${STATIC_BUILD_DIR}

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v5

      - uses: actions/setup-node@v5
        with:
          node-version: 22
          cache: npm

      - name: Build
        run: |
          npm ci
          npm run build

      - name: Deploy
        shell: bash
        env:
          ${STATIC_CI_SECRET}: ${gh(`secrets.${STATIC_CI_SECRET}`)}
        run: |
          set -euo pipefail
          if [[ -z "$${STATIC_CI_SECRET}" ]]; then echo "::error::Add the ${STATIC_CI_SECRET} repository secret"; exit 1; fi
          if [[ ! -f "$SITE_DIR/${STATIC_INDEX}" ]]; then echo "::error::$SITE_DIR/${STATIC_INDEX} not found; set SITE_DIR to the build folder"; exit 1; fi
          # The folder's contents, so ${STATIC_INDEX} is at the top of the archive.
          tar -czf site.tar.gz -C "$SITE_DIR" .
          # The URL is passed from the environment and never printed.
          curl -sS --fail-with-body --retry 3 -X POST -H 'Content-Type: application/gzip' --data-binary @site.tar.gz "$${STATIC_CI_SECRET}"
          echo
          echo "Uploaded $(du -h site.tar.gz | cut -f1) from $SITE_DIR" >> "$GITHUB_STEP_SUMMARY"
`;
}
