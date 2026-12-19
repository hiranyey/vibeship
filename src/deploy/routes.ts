import type { CaddyApi, RouteSpec } from '../caddy/client.ts';
import type { Db } from '../db/db.ts';
import { StaticReleases } from './static-site.ts';

type RouteRow = { routeId: number; hostname: string; upstream: string; name: string; spa: number | null; release: string | null };

/** How often routes are pushed to Caddy, so a hostname or port change reaches it within this long. */
export const ROUTE_SYNC_INTERVAL_MS = 10_000;

/**
 * Keeps Caddy's routes equal to the database. Runs on boot and then on a
 * timer, so a restarted Caddy (which comes back with only its base config) is
 * rebuilt within one interval.
 */
export class RouteSync {
  readonly #db: Db;
  readonly #caddy: CaddyApi;
  #timer: NodeJS.Timeout | null = null;
  #failing = false;

  constructor(deps: { db: Db; caddy: CaddyApi }) {
    this.#db = deps.db;
    this.#caddy = deps.caddy;
  }

  /** Routes for projects that have a healthy version to serve. */
  desired(): RouteSpec[] {
    return this.#db.all<RouteRow>(
      `SELECT r.id AS routeId, r.hostname, r.upstream, p.name, s.spa, s.current_release AS release
       FROM routes r
       JOIN projects p ON p.id = r.project_id
       LEFT JOIN image_sources i ON i.project_id = p.id
       LEFT JOIN static_sources s ON s.project_id = p.id
       WHERE (i.current_digest IS NOT NULL OR p.current_compose_version_id IS NOT NULL OR s.current_release IS NOT NULL)
         AND p.status != 'stopped'
       ORDER BY r.id`,
    ).map((r) => ({
      routeId: r.routeId,
      hostname: r.hostname,
      upstream: r.upstream,
      ...(r.release ? { files: StaticReleases.routeFiles(r.name, r.release, r.spa === 1) } : {}),
    }));
  }

  async reconcile(): Promise<boolean> {
    const changed = await this.#caddy.reconcile(this.desired());
    if (changed) console.log('Caddy routes rebuilt from the database');
    return changed;
  }

  start(intervalMs = ROUTE_SYNC_INTERVAL_MS): void {
    const tick = async () => {
      try {
        await this.reconcile();
        if (this.#failing) console.log('Caddy route sync recovered');
        this.#failing = false;
      } catch (err) {
        // Log once per outage rather than every interval.
        if (!this.#failing) console.error(`Caddy route sync failed: ${(err as Error).message}`);
        this.#failing = true;
      }
    };
    void tick();
    this.#timer ??= setInterval(tick, intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
