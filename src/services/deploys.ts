import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { actorLabel, type RequestContext } from '../actor.ts';
import type { CaddyApi } from '../caddy/client.ts';
import type { Db } from '../db/db.ts';
import type { DeployEngine, DeployStatus } from '../deploy/engine.ts';
import type { FileDrift, ProjectFiles } from '../deploy/files.ts';
import type { DeployLogs, LogLine } from '../deploy/logs.ts';
import type { DeployQueue } from '../deploy/queue.ts';
import type { BundleDownload } from '../deploy/fetch-bundle.ts';
import { checkSite, readSiteArchive, type SiteFile, siteDigest, STATIC_KEEP_RELEASES, type StaticReleases } from '../deploy/static-site.ts';
import { SiteFromUrlInput } from '../schemas.ts';
import type { ContainerSummary, DockerRunner, LifecycleAction } from '../docker/runner.ts';
import { AppError, notFound } from '../errors.ts';
import { DeployInput } from '../schemas.ts';
import type { AuditLog } from './audit.ts';
import type { Project, ProjectService, StaticRelease } from './projects.ts';
import { parseInput } from './validate.ts';

export type DeployTrigger = 'webhook' | 'ui' | 'api' | 'mcp' | 'recovery';

export type Deploy = {
  id: number;
  projectId: number;
  trigger: DeployTrigger;
  digest: string | null;
  composeVersionId: number | null;
  status: DeployStatus;
  failureReason: string | null;
  actor: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

type DeployRow = {
  id: number;
  project_id: number;
  trigger: DeployTrigger;
  digest: string | null;
  compose_version_id: number | null;
  status: DeployStatus;
  failure_reason: string | null;
  actor: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type DriftReport = {
  /** Files on disk that differ from what Vibeship last wrote: hand edits. */
  files: FileDrift[];
  /** True when env or settings changed in the database since the last deploy. */
  pendingChanges: boolean;
};

/** A project's live state, read from Docker rather than stored. */
export type ProjectStatus = {
  project: string;
  status: Project['status'];
  hostname: string;
  /** The digest or compose version that last deployed healthy. */
  liveVersion: string | null;
  containers: ContainerSummary[];
  lastDeploy: Deploy | null;
};

export class DeployService {
  readonly #db: Db;
  readonly #audit: AuditLog;
  readonly #projects: ProjectService;
  readonly #engine: DeployEngine;
  readonly #queue: DeployQueue;
  readonly #logs: DeployLogs;
  readonly #files: ProjectFiles;
  readonly #releases: StaticReleases;
  readonly #docker: DockerRunner;
  readonly #caddy: CaddyApi;
  readonly #downloadBundle: BundleDownload;

  constructor(deps: {
    db: Db;
    audit: AuditLog;
    projects: ProjectService;
    engine: DeployEngine;
    queue: DeployQueue;
    logs: DeployLogs;
    files: ProjectFiles;
    releases: StaticReleases;
    docker: DockerRunner;
    caddy: CaddyApi;
    downloadBundle: BundleDownload;
  }) {
    this.#db = deps.db;
    this.#audit = deps.audit;
    this.#projects = deps.projects;
    this.#engine = deps.engine;
    this.#queue = deps.queue;
    this.#logs = deps.logs;
    this.#files = deps.files;
    this.#releases = deps.releases;
    this.#docker = deps.docker;
    this.#caddy = deps.caddy;
    this.#downloadBundle = deps.downloadBundle;
  }

  /** Queues a deploy and returns at once; follow it with `get` and `logs`. */
  request(ctx: RequestContext, projectId: number, rawInput: unknown, trigger: Exclude<DeployTrigger, 'recovery'>): Deploy {
    const input = parseInput(DeployInput, rawInput ?? {});
    const deploy = this.#db.transaction(() => {
      const project = this.#projects.get(projectId);
      let composeVersionId: number | null = null;
      let digest = input.digest ?? null;
      if (project.kind === 'static') {
        if (input.composeVersion) throw new AppError('validation', 'composeVersion only applies to compose projects');
        digest = this.#releaseToDeploy(project, input.digest);
      } else if (project.kind === 'compose') {
        if (input.digest) throw new AppError('validation', 'digest only applies to image projects; pass composeVersion');
        // The latest saved version unless one is named, e.g. to go back to an earlier one.
        composeVersionId = this.#projects.getComposeVersion(projectId, input.composeVersion ?? project.compose!.version).id;
      } else if (input.composeVersion) {
        throw new AppError('validation', 'composeVersion only applies to compose projects');
      }
      const { lastInsertRowid: id } = this.#db.run(
        'INSERT INTO deploys (project_id, trigger, digest, compose_version_id, actor) VALUES (?, ?, ?, ?, ?)',
        projectId, trigger, digest, composeVersionId, actorLabel(ctx.actor),
      );
      const version = project.kind === 'compose'
        ? { composeVersion: input.composeVersion ?? project.compose!.version }
        : { digest: digest ?? 'latest' };
      this.#audit.record(ctx, 'deploy.request', `deploy:${id}`, { project: project.name, ...version, trigger });
      return this.get(id);
    });
    this.#queue.kick(projectId);
    return deploy;
  }

  /**
   * Stores an uploaded static site as a release and queues its deploy. The
   * files are checked first (see `checkSite`), so a bad upload changes nothing.
   * Old releases beyond the newest few are deleted, except the live one.
   */
  uploadSite(ctx: RequestContext, projectId: number, files: SiteFile[], trigger: Exclude<DeployTrigger, 'recovery'>): { release: StaticRelease; deploy: Deploy } {
    const project = this.#projects.get(projectId);
    if (project.kind !== 'static') {
      throw new AppError('validation', `${project.name} is ${project.kind === 'image' ? 'an image' : 'a compose'} project; only static projects take site uploads`);
    }
    const sizeBytes = checkSite(files);
    const digest = siteDigest(files);
    this.#releases.write(project.name, digest, files);
    const by = actorLabel(ctx.actor);
    this.#db.transaction(() => {
      // Uploading a release again makes it the newest.
      this.#db.run(
        `INSERT INTO static_releases (project_id, digest, file_count, size_bytes, created_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, digest) DO UPDATE SET created_by = excluded.created_by, created_at = excluded.created_at`,
        project.id, digest, files.length, sizeBytes, by,
      );
      this.#audit.record(ctx, 'release.upload', `project:${project.id}`, { name: project.name, digest, files: files.length, bytes: sizeBytes });
    });
    const deploy = this.request(ctx, project.id, { digest }, trigger);
    this.#pruneReleases(project.id);
    const release = this.#projects.listReleases(project.id).find((r) => r.digest === digest)!;
    return { release, deploy };
  }

  /**
   * Downloads a zip, tar or tar.gz from `url`, stores it as a release and
   * queues its deploy. Same checks as an uploaded archive, plus the download
   * safety rules (https, public addresses, size cap).
   */
  async deploySiteFromUrl(
    ctx: RequestContext,
    projectId: number,
    rawInput: unknown,
    trigger: Exclude<DeployTrigger, 'recovery'>,
  ): Promise<{ release: StaticRelease; deploy: Deploy }> {
    const input = parseInput(SiteFromUrlInput, rawInput ?? {});
    const project = this.#projects.get(projectId);
    if (project.kind !== 'static') {
      throw new AppError('validation', `${project.name} is ${project.kind === 'image' ? 'an image' : 'a compose'} project; only static projects take site uploads`);
    }
    const bytes = await this.#downloadBundle(input.url);
    const files = readSiteArchive(bytes, { unwrap: true, stripPrefix: input.subdir });
    return this.uploadSite(ctx, project.id, files, trigger);
  }

  /** The release a static deploy goes live with: the one named, or the newest upload. */
  #releaseToDeploy(project: Project, digest: string | undefined): string {
    const row = digest
      ? this.#db.get<{ digest: string }>('SELECT digest FROM static_releases WHERE project_id = ? AND digest = ?', project.id, digest)
      : this.#db.get<{ digest: string }>('SELECT digest FROM static_releases WHERE project_id = ? ORDER BY created_at DESC, digest LIMIT 1', project.id);
    if (!row) {
      throw digest
        ? new AppError('not_found', `${project.name} has no release ${digest}; list_releases shows the ones kept`)
        : new AppError('validation', `${project.name} has no uploaded site yet; upload one first`);
    }
    return row.digest;
  }

  /** Keeps the newest releases, the live one, and any a queued deploy will need. */
  #pruneReleases(projectId: number): void {
    const project = this.#projects.get(projectId);
    const keep = new Set(
      this.#db.all<{ digest: string }>(
        `SELECT digest FROM static_releases WHERE project_id = ? ORDER BY created_at DESC, digest LIMIT ?`, projectId, STATIC_KEEP_RELEASES,
      ).map((r) => r.digest),
    );
    if (project.static?.currentRelease) keep.add(project.static.currentRelease);
    for (const { digest } of this.#db.all<{ digest: string }>(
      `SELECT digest FROM deploys WHERE project_id = ? AND status IN ('queued', 'running') AND digest IS NOT NULL`, projectId,
    )) keep.add(digest);
    for (const { digest } of this.#db.all<{ digest: string }>('SELECT digest FROM static_releases WHERE project_id = ?', projectId)) {
      if (keep.has(digest)) continue;
      this.#releases.remove(project.name, digest);
      this.#db.run('DELETE FROM static_releases WHERE project_id = ? AND digest = ?', projectId, digest);
    }
  }

  get(id: number): Deploy {
    const row = this.#db.get<DeployRow>('SELECT * FROM deploys WHERE id = ?', id);
    if (!row) throw notFound(`Deploy ${id}`);
    return view(row);
  }

  list(projectId: number, limit = 20): Deploy[] {
    this.#projects.get(projectId);
    return this.#db
      .all<DeployRow>('SELECT * FROM deploys WHERE project_id = ? ORDER BY id DESC LIMIT ?', projectId, Math.min(Math.max(limit, 1), 200))
      .map(view);
  }

  logs(deployId: number, afterSeq = 0): LogLine[] {
    this.get(deployId);
    return this.#logs.list(deployId, afterSeq);
  }

  drift(projectId: number): DriftReport {
    const project = this.#projects.get(projectId);
    const files = this.#files.drift(project.id, project.name);
    const live = this.#engine.renderCurrent(project);
    return { files, pendingChanges: live ? this.#files.pending(project.id, live) : false };
  }

  async status(projectId: number): Promise<ProjectStatus> {
    const p = this.#projects.get(projectId);
    const [last] = this.list(projectId, 1);
    return {
      project: p.name,
      status: p.status,
      hostname: p.hostname,
      liveVersion: p.kind === 'image'
        ? p.image?.currentDigest ?? null
        : p.kind === 'static'
          ? p.static?.currentRelease ?? null
          : p.deployedComposeVersion === null ? null : `compose version ${p.deployedComposeVersion}`,
      containers: p.kind === 'static' ? [] : await this.#docker.projectContainers(p.name),
      lastDeploy: last ?? null,
    };
  }

  /**
   * Stops, starts or restarts a deployed project's containers. A stopped
   * project's route is dropped, so its hostname answers 404 until it starts.
   * Refused while a deploy is queued or running, which would race it.
   */
  async lifecycle(ctx: RequestContext, projectId: number, action: LifecycleAction): Promise<ProjectStatus> {
    const project = this.#projects.get(projectId);
    this.#checkIdle(project);
    const dir = this.#files.dir(project.name);
    const live = this.#engine.current(project);
    if (!live || (project.kind !== 'static' && !existsSync(join(dir, 'compose.yaml')))) {
      throw new AppError('conflict', `${project.name} has not been deployed yet`);
    }
    const route = this.#db.get<{ id: number; hostname: string; upstream: string }>('SELECT id, hostname, upstream FROM routes WHERE project_id = ?', projectId);

    // A static site has no containers: stopping it only drops the route.
    if (project.kind !== 'static') await this.#docker.composeLifecycle({ project: project.name, dir }, action, () => {});
    const status = action === 'stop' ? 'stopped' : 'running';
    this.#db.transaction(() => {
      this.#db.run(`UPDATE projects SET status = ? WHERE id = ?`, status, projectId);
      this.#audit.record(ctx, `project.${action}`, `project:${projectId}`, { name: project.name });
    });
    // The route sync would catch up within its interval; this makes it immediate.
    if (route) {
      const change = action === 'stop'
        ? this.#caddy.deleteRoute(route.id)
        : this.#caddy.upsertRoute({ routeId: route.id, hostname: route.hostname, upstream: route.upstream, ...(live.site ? { files: live.site } : {}) });
      await change.catch(() => {});
    }
    return this.status(projectId);
  }

  #checkIdle(project: Project): void {
    const active = this.#db.get(`SELECT 1 FROM deploys WHERE project_id = ? AND status IN ('queued', 'running')`, project.id);
    if (active || this.#queue.isBusy(project.id)) {
      throw new AppError('conflict', `${project.name} has a deploy in progress; try again when it finishes`);
    }
  }

  /** Stops the containers, removes the route and generated files, then the rows. Keeps `data/` and named volumes unless asked. */
  async removeProject(ctx: RequestContext, projectId: number, opts: { deleteData?: boolean } = {}): Promise<void> {
    const project = this.#projects.get(projectId);
    this.#checkIdle(project);

    const dir = this.#files.dir(project.name);
    if (existsSync(join(dir, 'compose.yaml'))) {
      await this.#docker.composeDown({ project: project.name, dir }, () => {}, { volumes: opts.deleteData ?? false });
    }
    for (const { id } of this.#db.all<{ id: number }>('SELECT id FROM routes WHERE project_id = ?', projectId)) {
      // If Caddy is unreachable, the route sync drops the route once it is back.
      await this.#caddy.deleteRoute(id).catch(() => {});
    }
    this.#files.remove(project.name, { deleteData: opts.deleteData ?? false });
    // Releases are build output, not data: they always go.
    if (project.kind === 'static') this.#releases.removeAll(project.name);
    this.#projects.delete(ctx, projectId);
  }
}

function view(r: DeployRow): Deploy {
  return {
    id: r.id,
    projectId: r.project_id,
    trigger: r.trigger,
    digest: r.digest,
    composeVersionId: r.compose_version_id,
    status: r.status,
    failureReason: r.failure_reason,
    actor: r.actor,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}
