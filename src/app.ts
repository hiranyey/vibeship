import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HttpOidcClient, type OidcClient } from './auth/oidc.ts';
import type { Config } from './config.ts';
import type { Db } from './db/db.ts';
import { AppError } from './errors.ts';
import { apiRoutes } from './http/api.ts';
import { type AppEnv, authenticate, clientIp } from './http/auth.ts';
import { authRoutes } from './http/auth-routes.ts';
import { HOOKS_BODY_LIMIT_BYTES, hookRoutes } from './http/hooks.ts';
import { STATIC_UPLOAD_LIMIT_BYTES } from './deploy/static-site.ts';
import { mcpRoute } from './mcp/route.ts';
import type { Services } from './services/index.ts';
import { isUiPath, uiError, uiRoutes } from './ui/index.ts';

export type AppDeps = {
  config: Config;
  db: Db;
  services: Services;
  /** A fake for tests; by default built from `config.oidc`, or null when login isn't configured. */
  oidc?: OidcClient | null;
};

/** The API route that takes a static site archive, and so a larger body. */
const isUpload = (method: string, path: string) => method === 'POST' && /^\/api\/projects\/[^/]+\/releases$/.test(path);

const tooLarge = () => {
  throw new AppError('validation', 'The request body is too large');
};

/**
 * Every route except `/healthz` and the webhook (whose URL is its secret)
 * needs a session or an API token. Apps on the `web` network can reach
 * Vibeship directly without going through Caddy, so nothing relies on Caddy
 * to keep anyone out.
 */
export function createApp({ config, db, services, oidc }: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const login = oidc !== undefined ? oidc : config.oidc ? new HttpOidcClient(config.oidc) : null;

  app.get('/healthz', (c) => {
    db.get('SELECT 1');
    return c.json({ ok: true });
  });

  const auth = authenticate(config, services);
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/hooks/')) {
      c.set('ip', clientIp(c));
      c.set('principal', null);
      return next();
    }
    return auth(c, next);
  });

  // Each webhook route sets its own lower limit for JSON; site archives can be this large.
  app.use('/hooks/*', bodyLimit({ maxSize: HOOKS_BODY_LIMIT_BYTES, onError: tooLarge }));
  const apiLimit = bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge });
  const uploadLimit = bodyLimit({ maxSize: STATIC_UPLOAD_LIMIT_BYTES, onError: tooLarge });
  app.use('/api/*', (c, next) => (isUpload(c.req.method, c.req.path) ? uploadLimit(c, next) : apiLimit(c, next)));
  app.use('/mcp', bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge }));
  app.all('/mcp', mcpRoute(services, { publicUrl: config.publicUrl, baseDomain: config.baseDomain }));
  app.route('/hooks', hookRoutes({ services }));
  app.route('/auth', authRoutes({ config, services, oidc: login }));
  app.route('/api', apiRoutes({ config, services }));

  const ui = uiRoutes({ config, services });
  app.route('/', ui.app);

  app.notFound((c) => {
    if (isUiPath(c.req.path) && c.get('principal')?.kind === 'user') return ui.view.error(c, 404, 'Not found', 'There is no page here.');
    return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });

  app.onError((err, c) => {
    if (err instanceof AppError && isUiPath(c.req.path)) return uiError(ui.view, c, err);
    if (err instanceof AppError) {
      if (err.code === 'unauthorized') c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: { code: err.code, message: err.message, ...err.details } }, err.status);
    }
    console.error(err);
    return c.json({ error: { code: 'internal', message: 'Internal server error' } }, 500);
  });

  return app;
}
