import { z } from 'zod';

// Input schemas shared by the HTTP API and the MCP tools.

/**
 * Names that would shadow a container or network alias Vibeship relies on,
 * since every project's routed container joins `web` as `<project>`.
 */
export const RESERVED_NAMES = ['caddy', 'caddy-api', 'caddy-admin', 'vibeship', 'web', 'localhost'] as const;

/** A DNS label that also works as a compose project name and folder name. */
const dnsLabel = z
  .string()
  .regex(/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/, 'use 1-32 lowercase letters, digits and hyphens, starting with a letter');

export const ProjectName = dnsLabel.refine(
  (n) => !(RESERVED_NAMES as readonly string[]).includes(n),
  { message: `is reserved (${RESERVED_NAMES.join(', ')})` },
);

export const Hostname = z.string().toLowerCase().regex(/^[a-z0-9.-]{1,253}$/, 'must be a hostname');

const Port = z.number().int().min(1).max(65535);

export const ImageRef = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][A-Za-z0-9._/:-]*$/, 'must be an image reference like registry/library/app:tag, without a digest');

/** An image digest, as the webhook and `deploy` accept it. */
export const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const Digest = z.string().regex(DIGEST_PATTERN, 'must be sha256:<64 hex characters>');

const HealthPath = z.string().max(255).regex(/^\/\S*$/, 'must start with /');
const MemLimit = z.string().regex(/^\d+[kmg]?$/i, 'must look like 512m or 1g');

export const DATA_OWNER_PATTERN = /^\d{1,5}:\d{1,5}$/;
const DATA_OWNER_MESSAGE = 'must be "<uid>:<gid>" like "1000:1000"';
/** Who owns an image project's `data/` folder: numeric uid and gid, each 0-65535. */
export const DataOwner = z
  .string({ error: DATA_OWNER_MESSAGE })
  // One check, so a bad value gets one message.
  .refine((v) => DATA_OWNER_PATTERN.test(v) && v.split(':').every((n) => Number(n) <= 65535), DATA_OWNER_MESSAGE);

/** "1000:1000" as numbers; the input was checked by `DataOwner`. */
export function parseDataOwner(owner: string): { uid: number; gid: number } {
  const [uid, gid] = owner.split(':').map(Number);
  return { uid: uid!, gid: gid! };
}

export const ImageSourceFields = z.object({
  imageRef: ImageRef,
  containerPort: Port,
  registryId: z.number().int().positive().nullable().optional(),
  healthPath: HealthPath.nullable().optional(),
  memLimit: MemLimit.nullable().optional(),
  dataOwner: DataOwner.nullable().optional(),
});

/** Only image projects have a data owner; a compose service sets `user:` itself. */
export const COMPOSE_DATA_OWNER_MESSAGE = 'only image projects have a data owner; in a compose file, set user: on the service or use a named volume';

export const ComposeVersionFields = z.object({
  composeYaml: z.string().min(1).max(256 * 1024),
  /** The service Caddy routes to. */
  routedService: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/, 'must be a compose service name'),
  port: Port,
  healthPath: HealthPath.nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});
export type ComposeVersionFields = z.infer<typeof ComposeVersionFields>;

/** Static projects: whether unknown paths serve /index.html (a single-page app) instead of a 404. */
export const StaticSourceFields = z.object({
  spa: z.boolean().optional(),
});

/** Only image projects take these; refused on the others rather than ignored. */
export const IMAGE_ONLY_FIELDS = ['imageRef', 'containerPort', 'registryId', 'healthPath', 'memLimit', 'dataOwner'] as const;

export const CreateProjectInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), name: ProjectName, hostname: Hostname.optional() }).extend(ImageSourceFields.shape),
  z.object({ kind: z.literal('compose'), name: ProjectName, hostname: Hostname.optional() }).extend(ComposeVersionFields.shape)
    // Refused rather than silently dropped, so nobody thinks it applies. null is "not set" and is fine.
    .extend({ dataOwner: z.null({ error: COMPOSE_DATA_OWNER_MESSAGE }).optional() }),
  z.strictObject({ kind: z.literal('static'), name: ProjectName, hostname: Hostname.optional() }).extend(StaticSourceFields.shape),
]);
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

/** Name and kind never change. Compose changes go through a new compose version. */
export const UpdateProjectInput = z
  .object({ hostname: Hostname, spa: z.boolean() })
  .extend(ImageSourceFields.shape)
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateProjectInput = z.infer<typeof UpdateProjectInput>;

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Compose reads these from the project's .env as its own settings, e.g. COMPOSE_FILE. Matched case-insensitively. */
export const RESERVED_ENV_PREFIXES = ['COMPOSE_', 'DOCKER_'] as const;
export const ENV_VALUE_MAX_BYTES = 64 * 1024;

export const EnvKey = z
  .string()
  .regex(ENV_KEY_PATTERN, 'must be a valid environment variable name')
  .refine((k) => !RESERVED_ENV_PREFIXES.some((p) => k.toUpperCase().startsWith(p)), 'COMPOSE_* and DOCKER_* names are reserved for Docker');
const EnvValue = z.string().max(ENV_VALUE_MAX_BYTES).refine((v) => !v.includes('\0'), 'must not contain NUL');

/** MCP `set_env`: set some keys and unset others, leaving the rest alone. */
export const SetEnvInput = z
  .object({
    set: z.record(EnvKey, z.object({ value: EnvValue, secret: z.boolean().default(false) })).default({}),
    unset: z.array(EnvKey).default([]),
  })
  .refine((v) => !v.unset.some((k) => k in v.set), 'a key cannot be both set and unset');
export type SetEnvInput = z.infer<typeof SetEnvInput>;

/**
 * `PUT /api/projects/:id/env`: the full list of env vars. Because secrets are
 * write-only, an existing secret can be kept by sending it without a value.
 */
export const ReplaceEnvInput = z
  .array(z.object({ key: EnvKey, value: EnvValue.optional(), secret: z.boolean().default(false) }))
  .max(500)
  .refine((list) => new Set(list.map((e) => e.key)).size === list.length, 'keys must be unique');
export type ReplaceEnvInput = z.infer<typeof ReplaceEnvInput>;

/** MCP `deploy_site_from_url` and `POST /api/projects/:id/releases/from-url`. */
export const SiteFromUrlInput = z.object({
  url: z.string().min(1).max(2048),
  /** Folder inside the archive whose contents are the site, e.g. `dist`. */
  subdir: z.string().min(1).max(1024).optional(),
});
export type SiteFromUrlInput = z.infer<typeof SiteFromUrlInput>;

export const DeployInput = z
  .object({
    /** Image projects: an image digest. Static projects: a release digest. */
    digest: Digest.optional(),
    composeVersion: z.number().int().positive().optional(),
  })
  .refine((v) => !(v.digest && v.composeVersion), 'pass a digest or a compose version, not both');
export type DeployInput = z.infer<typeof DeployInput>;

export const TokenScope = z.enum(['read', 'deploy', 'admin']);
export type TokenScope = z.infer<typeof TokenScope>;

export const CreateTokenInput = z.object({
  name: z.string().trim().min(1).max(100),
  scope: TokenScope,
  expiresAt: z.iso.datetime().refine((d) => Date.parse(d) > Date.now(), 'must be in the future').nullable().optional(),
});
export type CreateTokenInput = z.infer<typeof CreateTokenInput>;
