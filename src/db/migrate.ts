import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';

export const defaultMigrationsDir = fileURLToPath(new URL('./migrations/', import.meta.url));

type Migration = { version: number; name: string; sql: string };

/**
 * A migration that starts with this line runs with foreign keys off, as
 * SQLite needs to rebuild a table that others reference: otherwise dropping
 * the old table would cascade into its children. Foreign keys are checked
 * before it commits.
 */
export const FOREIGN_KEYS_OFF = '-- migrate: foreign-keys-off';

function loadMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const match = /^(\d+)_([\w-]+)\.sql$/.exec(file);
    if (!match) throw new Error(`Migration file name must look like 001_name.sql: ${file}`);
    migrations.push({ version: Number(match[1]), name: match[2]!, sql: readFileSync(join(dir, file), 'utf8') });
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migrations must be numbered 1, 2, 3... without gaps; found ${m.version} at position ${i + 1}`);
  });
  return migrations;
}

/** Applies every migration newer than the database, each in its own transaction. Returns the versions applied. */
export function migrate(db: Db, dir: string = defaultMigrationsDir): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  const current = db.get<{ v: number | null }>('SELECT max(version) AS v FROM schema_migrations')?.v ?? 0;
  const migrations = loadMigrations(dir);
  if (current > migrations.length) {
    throw new Error(`Database is at migration ${current} but this build only knows ${migrations.length}; refusing to start an older build`);
  }

  const applied: number[] = [];
  for (const m of migrations.slice(current)) {
    const keysOff = m.sql.startsWith(FOREIGN_KEYS_OFF);
    // Only takes effect outside a transaction.
    if (keysOff) db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(m.sql);
        if (keysOff) {
          const broken = db.all<{ table: string; parent: string }>('PRAGMA foreign_key_check');
          if (broken.length > 0) {
            throw new Error(`Migration ${m.version} broke foreign keys: ${broken.map((b) => `${b.table} -> ${b.parent}`).join(', ')}`);
          }
        }
        db.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', m.version, m.name);
      });
    } finally {
      if (keysOff) db.exec('PRAGMA foreign_keys = ON');
    }
    applied.push(m.version);
  }
  return applied;
}
