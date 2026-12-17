import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, RowDataPacket } from 'mysql2/promise';

export const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url).pathname;
const FILE_RE = /^\d{3}-[a-z0-9-]+\.sql$/;

export type Migration = { name: string; sql: string; checksum: string };

export async function listMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Applies pending migrations in order and records them in `schema_migrations`.
 * A changed checksum on an applied file is an error: add a new NNN file instead.
 * The pool must allow multipleStatements.
 */
export async function migrate(pool: Pool, migrations: Migration[], log = console.log): Promise<string[]> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(120) NOT NULL PRIMARY KEY,
    checksum CHAR(64) NOT NULL,
    applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const [rows] = await pool.query<RowDataPacket[]>('SELECT name, checksum FROM schema_migrations');
  const applied = new Map(rows.map((r) => [r.name as string, r.checksum as string]));
  const done: string[] = [];

  for (const m of migrations) {
    const prev = applied.get(m.name);
    if (prev) {
      if (prev !== m.checksum) throw new Error(`Migration ${m.name} changed after it was applied. Add a new file instead.`);
      continue;
    }
    log(`  apply ${m.name}`);
    await pool.query(m.sql);
    await pool.query('INSERT INTO schema_migrations (name, checksum) VALUES (?, ?)', [m.name, m.checksum]);
    done.push(m.name);
  }
  return done;
}
