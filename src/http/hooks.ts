import { Hono } from 'hono';
import { z } from 'zod';
import { systemContext } from '../actor.ts';
import { readSiteArchive, STATIC_UPLOAD_LIMIT_BYTES } from '../deploy/static-site.ts';
import { parseImageRef } from '../docker/image-ref.ts';
import { AppError } from '../errors.ts';
import { Digest } from '../schemas.ts';
import type { Services } from '../services/index.ts';
import { parseInput } from '../services/validate.ts';
import type { AppEnv } from './auth.ts';
import { readBodyBytes } from './body.ts';

/** The largest JSON body an image project's webhook accepts. */
export const WEBHOOK_BODY_LIMIT_BYTES = 16 * 1024;

/** The largest body any webhook accepts: a static project's site archive. */
export const HOOKS_BODY_LIMIT_BYTES = STATIC_UPLOAD_LIMIT_BYTES;

/** The request body a static project's webhook refuses, with the reason. */
export const STATIC_WEBHOOK_JSON_MESSAGE = 'This is a static project: send the site as a .tar.gz request body, e.g. curl --data-binary @site.tar.gz -H "Content-Type: application/gzip" "$WEBHOOK_URL"';

export const WebhookInput = z.object({
  digest: Digest,
  /**
   * Optional: the image the CI pushed, e.g. `registry/library/app` or
   * `registry/library/app:main`. If given, it must be the project's repository.
   */
  image: z.string().max(255).optional(),
});

/**
 * `POST /hooks/deploy/:token`, called by CI. The token names the project.
 *
 * - Image projects: CI has pushed an image, and the body carries only its
 *   digest. The deploy pulls `<project repository>@<digest>`, so a digest from
 *   another repository fails at the pull and never replaces the running version.
 * - Static projects: the body is the built site as a zip, tar or tar.gz archive.
 *   It is checked and stored as a release, then deployed.
 */
export function hookRoutes(deps: { services: Services }): Hono<AppEnv> {
  const s = deps.services;
  const app = new Hono<AppEnv>();

  app.post('/deploy/:token', async (c) => {
    const project = s.projects.findByWebhookToken(c.req.param('token'));
    // The same answer for unknown and rotated tokens, so neither can be probed.
    if (!project || project.kind === 'compose') throw new AppError('not_found', 'Unknown webhook');
    const ctx = { ...systemContext, ip: c.get('ip') };

    if (project.kind === 'static') {
      if (c.req.header('content-type')?.includes('application/json')) throw new AppError('validation', STATIC_WEBHOOK_JSON_MESSAGE);
      const files = readSiteArchive(await readBodyBytes(c, STATIC_UPLOAD_LIMIT_BYTES));
      const { release, deploy } = s.deploys.uploadSite(ctx, project.id, files, 'webhook');
      return c.json({ deploy: { id: deploy.id, status: deploy.status, digest: deploy.digest }, release }, 202);
    }
    if (!project.image) throw new AppError('not_found', 'Unknown webhook');

    let raw: unknown;
    try {
      raw = JSON.parse((await readBodyBytes(c, WEBHOOK_BODY_LIMIT_BYTES)).toString('utf8'));
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('validation', 'Send JSON like {"digest": "sha256:…"}');
    }
    const input = parseInput(WebhookInput, raw);
    if (input.image !== undefined) {
      const sent = input.image.includes('@') ? input.image.slice(0, input.image.indexOf('@')) : input.image;
      let repository: string | null = null;
      try {
        repository = parseImageRef(sent).repository;
      } catch {
        // Falls through to the mismatch error.
      }
      if (repository !== parseImageRef(project.image.imageRef).repository) {
        throw new AppError('validation', `image: this webhook deploys ${parseImageRef(project.image.imageRef).repository}, not ${sent}`);
      }
    }

    const d = s.deploys.request(ctx, project.id, { digest: input.digest }, 'webhook');
    return c.json({ deploy: { id: d.id, status: d.status, digest: d.digest } }, 202);
  });

  return app;
}
