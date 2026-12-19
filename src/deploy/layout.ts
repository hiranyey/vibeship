// The layout every project shares on the host and inside Docker. The deploy
// code and the MCP deploy guide both read these, so the guide can't describe
// a different layout from the one deployed.

/** The external network Caddy, Vibeship and every project's routed container join. */
export const WEB_NETWORK = 'web';

/** The generated compose file in each project folder. */
export const COMPOSE_FILE = 'compose.yaml';

/** The generated env file in each project folder; holds decrypted values, secrets included. */
export const ENV_FILE = '.env';
export const ENV_FILE_MODE = 0o600;

/** The project's persistent folder, `<STACK_ROOT>/<project>/data`. */
export const DATA_DIR = 'data';

/** The label in an image project's generated file recording its `dataOwner`. */
export const DATA_OWNER_LABEL = 'dev.vibeship.data-owner';

/** Where an image project's container sees `data/`. */
export const IMAGE_DATA_MOUNT = '/data';

/**
 * Static projects' releases live in `<STACK_ROOT>/_static/<project>/<hex>/`,
 * apart from the project folders, so Caddy can mount this tree alone and
 * never sees an `.env`. Project names start with a letter, so none clashes.
 */
export const STATIC_DIR = '_static';

/** Where Caddy's container mounts `<STACK_ROOT>/_static`, read-only. */
export const CADDY_STATIC_ROOT = '/srv/static';

/** Every static release must have this at its top. */
export const STATIC_INDEX = 'index.html';

/** Served with status 404 for unknown paths, if a release has it and is not a single-page app. */
export const STATIC_NOT_FOUND_PAGE = '404.html';
