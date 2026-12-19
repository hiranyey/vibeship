/** The Caddy server block Vibeship owns; it must exist in Caddy's base config. */
export const CADDY_SERVER = 'vibeship';
/** Routes Vibeship manages carry an `@id` with this prefix; others are left alone. */
const ID_PREFIX = 'vs-route-';

/**
 * One project's route. A container route proxies to `upstream`; a static
 * project's route (with `files`) serves the folder of its live release
 * instead, and its `upstream` is only a label.
 */
export type RouteSpec = { routeId: number; hostname: string; upstream: string; files?: { root: string; spa: boolean } };

export interface CaddyApi {
  upsertRoute(route: RouteSpec): Promise<void>;
  deleteRoute(routeId: number): Promise<void>;
  /** Makes Caddy's managed routes exactly `routes`. Returns true if anything changed. */
  reconcile(routes: RouteSpec[]): Promise<boolean>;
}

type CaddyHandler = {
  handler?: string;
  upstreams?: Array<{ dial?: string }>;
  routes?: CaddyRoute[];
  root?: string;
  uri?: string;
  [key: string]: unknown;
};

type CaddyRoute = {
  '@id'?: string;
  match?: Array<Record<string, unknown> & { host?: string[] }>;
  handle?: CaddyHandler[];
  terminal?: boolean;
};

/** Served with the files of every static site. HTML and assets are revalidated with their ETag, so a new release shows at once. */
export const STATIC_RESPONSE_HEADERS = { 'Cache-Control': ['no-cache'], 'X-Content-Type-Options': ['nosniff'] };

/**
 * Serves a static release: a path that is a file (or a folder, which
 * redirects to its trailing slash and serves its index.html) is sent as it
 * is. Anything else gets /index.html with 200 for a single-page app, or the
 * site's own 404.html with status 404 if it has one, or a plain 404.
 */
function staticHandler(files: { root: string; spa: boolean }): CaddyHandler {
  const path = '{http.request.uri.path}';
  const fallback: CaddyRoute[] = files.spa
    ? [{ handle: [{ handler: 'rewrite', uri: '/index.html' }, { handler: 'file_server' }] }]
    : [
        {
          match: [{ file: { try_files: ['/404.html'] } }],
          handle: [{ handler: 'rewrite', uri: '/404.html' }, { handler: 'file_server', status_code: 404 }],
          terminal: true,
        },
        { handle: [{ handler: 'static_response', status_code: 404, body: 'Not found\n' }] },
      ];
  return {
    handler: 'subroute',
    routes: [
      // The file matcher and file_server both read the root from this variable.
      { handle: [{ handler: 'vars', root: files.root }, { handler: 'headers', response: { set: STATIC_RESPONSE_HEADERS } }] },
      { match: [{ file: { try_files: [path, `${path}/`] } }], handle: [{ handler: 'file_server' }], terminal: true },
      ...fallback,
    ],
  };
}

export function routeJson(r: RouteSpec): CaddyRoute & { terminal: true } {
  return {
    '@id': `${ID_PREFIX}${r.routeId}`,
    match: [{ host: [r.hostname] }],
    handle: [r.files ? staticHandler(r.files) : { handler: 'reverse_proxy', upstreams: [{ dial: r.upstream }] }],
    terminal: true,
  };
}

/** Reduces a route to what Vibeship sets, to compare Caddy's state with the database. */
function summary(r: CaddyRoute): string {
  const first = r.handle?.[0];
  const inner = first?.handler === 'subroute' ? first.routes ?? [] : [];
  const handlers = inner.flatMap((route) => route.handle ?? []);
  const root = handlers.find((h) => h.handler === 'vars')?.root;
  const spa = handlers.some((h) => h.handler === 'rewrite' && h.uri === '/index.html');
  return JSON.stringify([r['@id'], r.match?.[0]?.host, first?.upstreams?.[0]?.dial, root ?? null, root ? spa : null]);
}

export class CaddyClient implements CaddyApi {
  readonly #base: string;

  constructor(adminUrl: string) {
    this.#base = adminUrl;
  }

  #call(method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.#base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  }

  async #ok(res: Response, what: string): Promise<void> {
    if (!res.ok) throw new Error(`Caddy ${what} failed with ${res.status}: ${(await res.text()).trim()}`);
  }

  #routesPath = `/config/apps/http/servers/${CADDY_SERVER}/routes`;

  async upsertRoute(route: RouteSpec): Promise<void> {
    const id = `${ID_PREFIX}${route.routeId}`;
    // PATCH on an @id replaces that route. A new one is inserted at the front,
    // ahead of the base config's catch-all 404 route.
    const res = await this.#call('PATCH', `/id/${id}`, routeJson(route));
    if (res.status === 404) {
      await this.#ok(await this.#call('PUT', `${this.#routesPath}/0`, routeJson(route)), `adding route ${id}`);
      return;
    }
    await this.#ok(res, `updating route ${id}`);
  }

  async deleteRoute(routeId: number): Promise<void> {
    const id = `${ID_PREFIX}${routeId}`;
    const res = await this.#call('DELETE', `/id/${id}`);
    if (res.status === 404) return;
    await this.#ok(res, `deleting route ${id}`);
  }

  async reconcile(routes: RouteSpec[]): Promise<boolean> {
    const res = await this.#call('GET', this.#routesPath);
    await this.#ok(res, 'reading routes');
    const current = ((await res.json()) as CaddyRoute[] | null) ?? [];

    const others = current.filter((r) => !r['@id']?.startsWith(ID_PREFIX));
    const desired = [...routes.map(routeJson), ...others];
    if (current.map(summary).join('\n') === desired.map(summary).join('\n')) return false;

    // One PATCH replaces the whole list; Caddy validates it before applying.
    await this.#ok(await this.#call('PATCH', this.#routesPath, desired), 'replacing routes');
    return true;
  }
}
