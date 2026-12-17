import { loadDbConfig } from '@lh/shared';
import { createPool } from './client';
import { listMigrations, migrate } from './migrate';

const cfg = loadDbConfig();
const pool = createPool(cfg, { multipleStatements: true });
try {
  const migrations = await listMigrations();
  console.log(`→ ${cfg.DEV_DB_NAME} @ ${cfg.DEV_DB_HOST}:${cfg.DEV_DB_PORT} (${migrations.length} migration files)`);
  const done = await migrate(pool, migrations);
  console.log(done.length ? `✓ applied ${done.length}` : '✓ up to date');
  const [tables] = await pool.query('SHOW TABLES');
  console.log(`  tables: ${(tables as Record<string, string>[]).map((r) => Object.values(r)[0]).join(', ')}`);
} finally {
  await pool.end();
}
