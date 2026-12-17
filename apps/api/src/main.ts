import { createDb, createPool, type Db } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import { Redis } from 'ioredis';
import { buildApp } from './app';

const host = process.env.API_HOST ?? '127.0.0.1';
const port = Number(process.env.API_PORT ?? 8796);

let db: Db | undefined;
let pool: ReturnType<typeof createPool> | undefined;
try {
  pool = createPool(loadDbConfig());
  db = createDb(pool);
} catch (e) {
  console.warn(`[api] database disabled: ${(e as Error).message}`);
}

const redisUrl = process.env.REDIS_URL;
const redisOpts = { maxRetriesPerRequest: 1, retryStrategy: (n: number) => Math.min(30_000, 500 * 2 ** Math.min(n, 6)) };
const redis = redisUrl ? new Redis(redisUrl, redisOpts) : undefined;
const sub = redisUrl ? new Redis(redisUrl, redisOpts) : undefined;
for (const c of [redis, sub]) c?.on('error', () => {}); // health reports Redis state; no log flood
if (!redisUrl) console.warn('[api] REDIS_URL not set: no live feed or engine health');

const app = await buildApp({ db, redis, sub, apiToken: process.env.API_TOKEN, logger: false });
await app.listen({ host, port });
console.log(`[api] listening on http://${host}:${port}`);

const stop = async () => {
  await app.close();
  redis?.disconnect();
  sub?.disconnect();
  await pool?.end();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
