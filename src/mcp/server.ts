import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DeployEngine } from '../deploy/engine.ts';
import { siteFromFiles } from '../deploy/static-site.ts';
import { AppError } from '../errors.ts';
import type { Principal } from '../http/auth.ts';
import type { TokenScope } from '../schemas.ts';
import type { Services } from '../services/index.ts';
import type { Project } from '../services/projects.ts';
import { scopeCovers } from '../services/tokens.ts';
import { guideContext, renderDeployGuide, serverInstructions, shipNewAppPrompt, snapshotProject } from './guide.ts';

type Deps = { services: Services; principal: Principal; publicUrl: string; baseDomain: string };

/** The general deploy guide as an MCP resource. */
export const GUIDE_URI = 'vibeship://guide';

/** A tool result as pretty JSON text. */
function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function error(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

const project = z.string().min(1).describe('Project name (or numeric id)');
const read: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const write: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/**
 * An MCP server for one request, holding only the tools the caller's token
 * may use. Every tool calls the same service layer as the HTTP API, and its
 * changes are audited under the token.
 */
export function createMcpServer({ services: s, principal, publicUrl, baseDomain }: Deps): McpServer {
  const server = new McpServer({ name: 'vibeship', version: '0.1.0' }, { instructions: serverInstructions(baseDomain) });
  const ctx = principal.ctx;

  const find = (ref: string): Project => (/^\d+$/.test(ref) ? s.projects.get(Number(ref)) : s.projects.getByName(ref));

  /** Registers a tool if the token's scope covers it, with errors turned into tool errors. */
  function tool<Shape extends z.ZodRawShape>(
    name: string,
    scope: TokenScope,
    config: { description: string; inputSchema: Shape; annotations: ToolAnnotations },
    run: (args: z.infer<z.ZodObject<Shape>>) => unknown,
    format: 'json' | 'markdown' = 'json',
  ): void {
    if (!scopeCovers(principal.scope, scope)) return;
    server.registerTool(name, config, (async (args: z.infer<z.ZodObject<Shape>>) => {
      // Listing already hides it; this keeps the check next to the action.
      if (!scopeCovers(principal.scope, scope)) return error(`${name} needs a ${scope} token`);
      try {
        const result = await run(args);
        return format === 'markdown' ? { content: [{ type: 'text', text: String(result) }] } : json(result);
      } catch (err) {
        if (err instanceof AppError) return error(`${err.code}: ${err.message}`);
        console.error(`MCP tool ${name} failed`, err);
        return error('internal error');
      }
    }) as never);
  }

  // Read

  tool('list_projects', 'read', {
    description: 'All projects with their kind (image, compose or static), hostname, status and live version: an image digest, a compose version number, or a static release digest.',
    inputSchema: {},
    annotations: read,
  }, () => s.projects.list().map((p) => ({
    id: p.id,
    name: p.name,
    kind: p.kind,
    hostname: p.hostname,
    status: p.status,
    liveVersion: p.kind === 'image' ? p.image?.currentDigest ?? null : p.kind === 'static' ? p.static?.currentRelease ?? null : p.deployedComposeVersion,
  })));

  tool('get_project', 'read', {
    description: 'A project\'s configuration, route, env vars (secret values are never returned), current version, latest compose file, and any drift between the files on disk and the database. For a static project, project.static has spa and currentRelease (list_releases has the rest); it has no env vars or files to drift.',
    inputSchema: { project },
    annotations: read,
  }, ({ project: ref }) => {
    const p = find(ref);
    return {
      project: p,
      env: s.env.list(p.id),
      composeYaml: p.compose ? s.projects.getComposeVersion(p.id, p.compose.version).composeYaml : undefined,
      drift: s.deploys.drift(p.id),
    };
  });

  tool('list_registries', 'read', {
    description: 'Registry logins for pulling private images: id, name, host, URL, username and whether a token is set (tokens are never returned). An image project uses the registry whose host matches its image; pass registryId to create_project or update_project to pick one explicitly.',
    inputSchema: {},
    annotations: read,
  }, () => s.registries.list());

  tool('get_status', 'read', {
    description: 'Live state from Docker: each of the project\'s containers with its state, plus the last deploy and the live version. A static project has no containers (Caddy serves its files), so containers is always empty; status and liveVersion say whether it is serving.',
    inputSchema: { project },
    annotations: read,
  }, ({ project: ref }) => s.deploys.status(find(ref).id));

  tool('get_resource_usage', 'read', {
    description: 'CPU and memory. Without project: the VM (cores, CPU %, memory used/total, load) and each project\'s share, busiest first. With project: that project\'s containers (none for a static project, which uses no CPU or memory of its own). cpuPercent is percent of one core (200 = two cores); cpuShare and memShare are percent of the whole VM.',
    inputSchema: { project: project.optional() },
    annotations: read,
  }, async ({ project: ref }) => {
    return ref ? s.metrics.project(find(ref).id) : s.metrics.overview();
  });

  tool('list_deploys', 'read', {
    description: 'Recent deploys of a project, newest first, with status and failure reason.',
    inputSchema: { project, limit: z.number().int().min(1).max(100).optional().describe('How many, default 10') },
    annotations: read,
  }, ({ project: ref, limit }) => s.deploys.list(find(ref).id, limit ?? 10));

  tool('get_deploy_logs', 'read', {
    description: 'Log lines of one deploy and its current status. Pass afterSeq (the last seq you saw) to get only newer lines; poll until status is healthy or failed.',
    inputSchema: {
      deployId: z.number().int().positive(),
      afterSeq: z.number().int().min(0).optional(),
    },
    annotations: read,
  }, ({ deployId, afterSeq }) => {
    const deploy = s.deploys.get(deployId);
    const lines = s.deploys.logs(deployId, afterSeq ?? 0);
    return {
      deploy,
      finished: deploy.status === 'healthy' || deploy.status === 'failed',
      lines,
      nextAfterSeq: lines.at(-1)?.seq ?? afterSeq ?? 0,
    };
  });

  tool('get_container_logs', 'read', {
    description: 'The tail of a container\'s logs. By default the routed container; for compose projects pass service to read another service. Static projects have no container and so no logs: use get_deploy_logs to see why an upload or deploy failed.',
    inputSchema: {
      project,
      service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/).optional().describe('Compose service name'),
      tail: z.number().int().min(1).max(2000).optional().describe('Lines, default 200'),
    },
    annotations: read,
  }, async ({ project: ref, service, tail }) => {
    const p = find(ref);
    if (p.kind === 'static') throw new AppError('not_found', `${p.name} is a static site, served by Caddy without a container, so it has no logs`);
    let container = DeployEngine.routedContainer(p);
    if (service && p.kind === 'compose' && service !== p.compose?.routedService && service !== p.name) {
      container = `${p.name}-${service}-1`;
    }
    if (!(await s.docker.inspectContainer(container))) throw new AppError('not_found', `No container ${container}; has ${p.name} been deployed?`);
    const lines: Array<{ stream: string; line: string }> = [];
    await s.docker.containerLogs(container, { tail: tail ?? 200, follow: false }, (stream, line) => lines.push({ stream, line }));
    return { container, lines };
  });

  tool('list_releases', 'read', {
    description: 'A static project\'s uploaded releases still on disk, newest first: digest, file count, size, who uploaded it and when, and which one is live. Deploy an earlier one with deploy { digest } to go back.',
    inputSchema: { project },
    annotations: read,
  }, ({ project: ref }) => s.projects.listReleases(find(ref).id));

  tool('get_deploy_guide', 'read', {
    description: 'How to ship an app to Vibeship, as markdown: image and registry conventions, persistent data, env vars and secrets, networking, health checks and rollback, the compose allowlist, a complete GitHub Actions workflow for the webhook, and troubleshooting with the exact error messages. With kind "static": how static sites (plain files served by Caddy, no container) are uploaded, what an archive may contain, how requests are served, going back to a release, deploy_site_from_url for a bundle over 1 MiB, and a CI workflow that posts the build as a .tar.gz. Without a project it is the general guide (optionally for one kind); with a project it fills in that project\'s real values (image, hostname, port, health path, data mount, env key names, live release, whether a webhook exists, last deploy). It never contains secret values, webhook URLs or tokens. Read it before creating or shipping a project.',
    inputSchema: {
      project: project.optional(),
      kind: z.enum(['image', 'compose', 'static']).optional().describe('Only the parts for this kind of project: image (a container from a registry), compose (a compose file) or static (plain files, no container); ignored when project is given'),
    },
    annotations: read,
  }, ({ project: ref, kind }) => renderDeployGuide({
    ctx: guideContext(s, baseDomain),
    kind,
    project: ref === undefined ? undefined : snapshotProject(s, find(ref)),
  }), 'markdown');

  // Resources and prompts are read-only, so every token gets them.

  server.registerResource('deploy-guide', GUIDE_URI, {
    title: 'Vibeship deploy guide',
    description: 'The general deploy guide for image and compose projects, with a summary of static projects; get_deploy_guide { kind: "static" } has the full static guide, and with a project it fills in that project.',
    mimeType: 'text/markdown',
  }, (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: renderDeployGuide({ ctx: guideContext(s, baseDomain) }) }] }));

  server.registerPrompt('ship_new_app', {
    title: 'Ship a new app',
    description: 'Walks through shipping a new app in the right order. Image: read the guide, create_project, set_env, rotate_webhook, the first CI push, then verify. Static (a site with no server code): read the guide, create_project, then upload_site for a small site, deploy_site_from_url for a bundle over 1 MiB, or rotate_webhook and a CI workflow, then verify.',
    argsSchema: {
      project: z.string().describe('The new project\'s name: a lowercase slug'),
      kind: z.enum(['image', 'compose', 'static']).optional().describe('image (default): a container image from a registry; compose: a compose file; static: plain files such as a built Vite site, served with no container'),
    },
  }, ({ project: name, kind }) => ({
    messages: [{ role: 'user', content: { type: 'text', text: shipNewAppPrompt(name, kind ?? 'image', baseDomain) } }],
  }));

  // Deploy

  tool('create_project', 'deploy', {
    description: 'Creates an image, compose or static project. Image projects need imageRef (without a digest) and containerPort; compose projects need composeYaml, routedService (the service to route to) and port; static projects (plain HTML, CSS and JS, served by Caddy with no container) need nothing more, and take spa: true for a single-page app. The hostname defaults to <name>.<base domain>. Nothing runs until you deploy, or for static projects until you upload_site or deploy_site_from_url.',
    inputSchema: {
      kind: z.enum(['image', 'compose', 'static']).describe('image: one container from a registry image; compose: a compose file with helpers such as a database; static: plain files (HTML, CSS, JS, images) served by Caddy with no container, best for any site with no server code'),
      name: z.string().describe('Lowercase slug: letters, digits and hyphens, starting with a letter'),
      hostname: z.string().optional(),
      imageRef: z.string().optional().describe('Image projects: e.g. registry.example.com/library/app:latest'),
      containerPort: z.number().int().optional().describe('Image projects: the port the app listens on'),
      registryId: z.number().int().optional().describe('Image projects: a registry id from list_registries; default is the one matching the image host'),
      healthPath: z.string().optional().describe('A path that answers 2xx when the app is healthy, e.g. /health'),
      memLimit: z.string().optional().describe('Image projects: e.g. 512m'),
      dataOwner: z.string().nullable().optional().describe('Image projects: "<uid>:<gid>" that owns the /data folder, e.g. "1000:1000" for an image that runs as the node user. Default: owned by root'),
      composeYaml: z.string().optional().describe('Compose projects: the compose file'),
      routedService: z.string().optional().describe('Compose projects: the service Caddy routes to'),
      port: z.number().int().optional().describe('Compose projects: the routed service\'s port'),
      note: z.string().optional(),
      spa: z.boolean().optional().describe('Static projects: true serves /index.html for paths that are not files (client-side routing); default false serves 404.html with status 404, if the site has one'),
    },
    annotations: write,
  }, (args) => s.projects.create(ctx, defined(args)));

  tool('update_project', 'deploy', {
    description: 'Changes a project\'s hostname, an image project\'s image, port, health path, registry, memory limit or data owner, or a static project\'s spa setting. Takes effect on the next deploy (a hostname or spa change within seconds once deployed). Compose files change with update_compose.',
    inputSchema: {
      project,
      hostname: z.string().optional(),
      imageRef: z.string().optional(),
      containerPort: z.number().int().optional(),
      registryId: z.number().int().nullable().optional().describe('A registry id from list_registries, or null to match by image host'),
      healthPath: z.string().nullable().optional(),
      memLimit: z.string().nullable().optional(),
      dataOwner: z.string().nullable().optional().describe('Image projects: "<uid>:<gid>" that owns /data, e.g. "1000:1000", or null for root. Applied on the next deploy'),
      spa: z.boolean().optional().describe('Static projects: serve /index.html for unknown paths'),
    },
    annotations: write,
  }, ({ project: ref, ...changes }) => s.projects.update(ctx, find(ref).id, defined(changes)));

  tool('upload_site', 'deploy', {
    description: 'Uploads a static project\'s files as a new release and deploys it: no image, container or CI needed. Send every file of the site, with index.html at the top; paths are relative, like "index.html" or "assets/app.js". Text files go as they are; binary files (images, fonts) as base64 with encoding "base64". The whole request is limited to 1 MiB, so for larger sites call deploy_site_from_url with a URL to a zip, tar.gz or tar bundle, or use the webhook (see get_deploy_guide). Returns the release and the deploy id; follow it with get_deploy_logs.',
    inputSchema: {
      project,
      files: z.array(z.object({
        path: z.string().min(1).describe('Relative path, e.g. index.html or css/site.css'),
        content: z.string().describe('The file\'s content: text, or base64 with encoding "base64"'),
        encoding: z.enum(['utf8', 'base64']).optional().describe('Default utf8'),
      })).min(1),
    },
    annotations: write,
  }, ({ project: ref, files }) => {
    const p = find(ref);
    const { release, deploy } = s.deploys.uploadSite(ctx, p.id, siteFromFiles(files), 'mcp');
    return { release, deployId: deploy.id, status: deploy.status, next: `Call get_deploy_logs with deployId ${deploy.id} until it is healthy or failed.` };
  });

  tool('deploy_site_from_url', 'deploy', {
    description: 'Downloads a static site bundle from a URL and deploys it as a new release. Use this for sites over 1 MiB, which upload_site cannot send. The URL must be https (http only if the server allows it) and must not resolve to a private, loopback or link-local address. The bundle may be a .zip, .tar.gz, .tgz or .tar, detected from its content; at most 50 MiB compressed, 200 MiB unpacked and 10,000 files. If the archive has a single top-level folder wrapping index.html, that folder is stripped; pass subdir to strip a named folder such as dist. Returns the same shape as upload_site: the release and the deploy id.',
    inputSchema: {
      project,
      url: z.string().min(1).describe('https URL of a zip, tar.gz or tar of the site'),
      subdir: z.string().min(1).optional().describe('Folder inside the archive whose contents are the site, e.g. dist'),
    },
    annotations: { ...write, openWorldHint: true },
  }, async ({ project: ref, url, subdir }) => {
    const p = find(ref);
    const { release, deploy } = await s.deploys.deploySiteFromUrl(ctx, p.id, defined({ url, subdir }), 'mcp');
    return { release, deployId: deploy.id, status: deploy.status, next: `Call get_deploy_logs with deployId ${deploy.id} until it is healthy or failed.` };
  });

  tool('update_compose', 'deploy', {
    description: 'Saves a new numbered version of a compose project\'s file, checked against the allowlist. It goes live when you deploy.',
    inputSchema: {
      project,
      composeYaml: z.string(),
      routedService: z.string(),
      port: z.number().int(),
      healthPath: z.string().optional(),
      note: z.string().optional(),
    },
    annotations: write,
  }, ({ project: ref, ...version }) => s.projects.addComposeVersion(ctx, find(ref).id, defined(version)));

  tool('set_env', 'deploy', {
    description: 'Sets and unsets env vars of an image or compose project; keys not mentioned are left alone. Mark secrets with secret: true; their values can never be read back. Takes effect on the next deploy. Static projects are refused: nothing reads env vars at runtime, so configuration goes into the build.',
    inputSchema: {
      project,
      set: z.record(z.string(), z.object({ value: z.string(), secret: z.boolean().optional() })).optional(),
      unset: z.array(z.string()).optional(),
    },
    annotations: write,
  }, ({ project: ref, set, unset }) => s.env.set(ctx, find(ref).id, defined({ set, unset })));

  tool('deploy', 'deploy', {
    description: 'Queues a deploy and returns its id at once. Image projects deploy the latest image for their tag, or a given digest; compose projects deploy their latest version, or a given composeVersion; static projects deploy their newest uploaded release, or a given release digest (from list_releases). Follow progress with get_deploy_logs.',
    inputSchema: {
      project,
      digest: z.string().optional().describe('Image projects: an image digest, sha256:…. Static projects: a release digest'),
      composeVersion: z.number().int().optional().describe('Compose projects: a saved version number'),
    },
    annotations: write,
  }, ({ project: ref, digest, composeVersion }) => {
    const d = s.deploys.request(ctx, find(ref).id, defined({ digest, composeVersion }), 'mcp');
    return { deployId: d.id, status: d.status, next: `Call get_deploy_logs with deployId ${d.id} until it is healthy or failed.` };
  });

  for (const action of ['restart', 'stop', 'start'] as const) {
    tool(action, 'deploy', {
      description: {
        restart: 'Restarts a deployed project\'s containers. For a static project, sends its route to Caddy again.',
        stop: 'Stops a deployed project\'s containers, or for a static project removes its route; its hostname answers 404 until start.',
        start: 'Starts a stopped project\'s containers again, or for a static project brings its route back.',
      }[action],
      inputSchema: { project },
      annotations: { ...write, destructiveHint: action === 'stop' },
    }, ({ project: ref }) => s.deploys.lifecycle(ctx, find(ref).id, action));
  }

  // Admin

  tool('delete_project', 'admin', {
    description: 'Removes a project\'s containers, route and database rows. Its data/ folder and named volumes are kept unless deleteData is true. A static project\'s releases are always deleted.',
    inputSchema: { project, deleteData: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ project: ref, deleteData }) => {
    const p = find(ref);
    await s.deploys.removeProject(ctx, p.id, { deleteData: deleteData ?? false });
    return { deleted: p.name, dataDeleted: deleteData ?? false };
  });

  tool('rotate_webhook', 'admin', {
    description: 'Creates the deploy webhook URL for an image or static project, or replaces the existing one (the old URL stops working at once). For an image project, CI posts {"digest": "sha256:..."} to it after pushing the image; for a static project, CI posts the built site as a .tar.gz body. The URL is returned only this once; store it as a CI secret.',
    inputSchema: { project },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ project: ref }) => {
    const p = find(ref);
    const replaced = p.hasWebhook;
    const { token, project: updated } = s.projects.rotateWebhook(ctx, p.id);
    return { url: `${publicUrl}/hooks/deploy/${token}`, replaced, project: updated.name };
  });

  return server;
}

/** Drops undefined fields, so the service schemas see only what the agent sent. */
function defined<T extends Record<string, unknown>>(v: T): Partial<T> {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) as Partial<T>;
}
