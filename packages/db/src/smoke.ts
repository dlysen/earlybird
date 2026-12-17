/** Round-trips one row through Drizzle to prove schema.ts matches the SQL. Leaves nothing behind. */
import { loadDbConfig } from '@lh/shared';
import { eq } from 'drizzle-orm';
import { createDb, createPool } from './client';
import { launches, verdicts } from './schema';

const pool = createPool(loadDbConfig());
const db = createDb(pool);
const id = `56:smoke:0x${'0'.repeat(64)}:0`;
try {
  await db.insert(launches).values({
    id, chainId: 56, source: 'v2',
    token: '0x0000000000000000000000000000000000000001', quote: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    pool: '0x0000000000000000000000000000000000000002', liquidityQuote: (5n * 10n ** 18n).toString(),
    block: 137_000_000n, detectedAt: new Date(), raw: { note: 'smoke' },
  });
  await db.insert(verdicts).values({ launchId: id, pass: false, score: 10, hardFails: ['honeypot'], flags: [], latencyMs: 42 });
  const [row] = await db.select().from(launches).where(eq(launches.id, id));
  const [v] = await db.select().from(verdicts).where(eq(verdicts.launchId, id));
  console.log('launch', row?.liquidityQuote, row?.block, typeof row?.raw, JSON.stringify(row?.raw));
  console.log('verdict', v?.pass, Array.isArray(v?.hardFails), JSON.stringify(v?.hardFails), v?.createdAt instanceof Date);
} finally {
  await db.delete(launches).where(eq(launches.id, id)); // cascades to verdicts
  const [left] = await db.select().from(verdicts).where(eq(verdicts.launchId, id));
  console.log('cleaned up:', left === undefined);
  await pool.end();
}
