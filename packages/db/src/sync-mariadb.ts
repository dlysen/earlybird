/** Copies migrations/*.sql to the shared ClaudeOS mariadb/db/earlybird/ folder (for `make migrate/backup`). */
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATIONS_DIR } from './migrate';

const target = new URL('../../../../../mariadb/db/earlybird/', import.meta.url).pathname;
await mkdir(target, { recursive: true });
for (const f of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'))) {
  await copyFile(join(MIGRATIONS_DIR, f), join(target, f));
  console.log(`  ${f} → ${target}`);
}
