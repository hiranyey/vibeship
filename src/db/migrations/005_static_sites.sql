-- migrate: foreign-keys-off
-- Static projects: a folder of files that Caddy serves itself, with no
-- container. SQLite cannot change a CHECK constraint in place, so `projects`
-- is rebuilt with 'static' allowed, keeping every row and id.
CREATE TABLE projects_new (
  id                         INTEGER PRIMARY KEY,
  name                       TEXT NOT NULL UNIQUE, -- slug: folder, compose project and network alias
  kind                       TEXT NOT NULL CHECK (kind IN ('image', 'compose', 'static')),
  hostname                   TEXT NOT NULL UNIQUE,
  status                     TEXT NOT NULL DEFAULT 'created'
                               CHECK (status IN ('created', 'deploying', 'running', 'failed', 'stopped')),
  webhook_token_hash         TEXT UNIQUE, -- SHA-256 hex
  created_by                 TEXT NOT NULL,
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  current_compose_version_id INTEGER REFERENCES compose_versions (id) ON DELETE SET NULL
);
INSERT INTO projects_new (id, name, kind, hostname, status, webhook_token_hash, created_by, created_at, updated_at, current_compose_version_id)
  SELECT id, name, kind, hostname, status, webhook_token_hash, created_by, created_at, updated_at, current_compose_version_id FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;

-- One row per static project. current_release is the live release's digest,
-- the static equivalent of image_sources.current_digest.
CREATE TABLE static_sources (
  project_id      INTEGER PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  spa             INTEGER NOT NULL DEFAULT 0 CHECK (spa IN (0, 1)), -- unknown paths serve /index.html
  current_release TEXT
);

-- Uploaded releases still on disk, at <STACK_ROOT>/_static/<project>/<hex>/.
-- The digest is a hash of the files' paths and contents, so uploading the
-- same site twice gives the same release.
CREATE TABLE static_releases (
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  digest     TEXT NOT NULL, -- sha256:<hex>
  file_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, digest)
) WITHOUT ROWID;
CREATE INDEX static_releases_newest ON static_releases (project_id, created_at DESC);
