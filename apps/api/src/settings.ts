/**
 * Trade sizes from the dashboard (Settings → Trade size), no rebuild needed (shared/settings.ts):
 * - GET    /settings/trade-sizes   the sizes in force, the .env defaults, what is saved, and the caps
 * - PUT    /settings/trade-sizes   { liveBnb?, paperBnb?, scoutMaxBnb?, scoutAutoBnb? } (null = back to .env)
 * - DELETE /settings/trade-sizes   every size back to .env
 *
 * Writes need the API token, are saved in `config` (key `trade-sizes`), audited in `config_audit`, and sent to
 * the engine as a `trade-sizes` command (it also loads them at start). The caps stay in .env.
 */
import { schema, type Db } from '@lh/db';
import {
  checkTradeSizes,
  effectiveSizes,
  MAX_SCOUT_MIN_HOLDERS,
  MAX_SCOUT_OPEN,
  MIN_TRADE_BNB,
  parseTradeSizes,
  sendCommand,
  TRADE_SIZE_ENV,
  TRADE_SIZE_KEYS,
  TRADE_SIZES_KEY,
  TradeSizes,
  type EffectiveSizes,
} from '@lh/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { controlKit } from './control';

const envNum = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

/** The `.env` bootstrap values (same defaults as packages/shared config.ts / live.ts). */
export const envSizes = (): EffectiveSizes => ({
  liveBnb: envNum(TRADE_SIZE_ENV.liveBnb, 0.001),
  paperBnb: envNum(TRADE_SIZE_ENV.paperBnb, 0.0004),
  scoutMaxBnb: envNum(TRADE_SIZE_ENV.scoutMaxBnb, 0.01),
  scoutAutoBnb: envNum(TRADE_SIZE_ENV.scoutAutoBnb, 0.005),
  scoutMaxOpen: Math.round(envNum(TRADE_SIZE_ENV.scoutMaxOpen, 3)),
  scoutMinHolders: Math.round(envNum(TRADE_SIZE_ENV.scoutMinHolders, 150)),
});
export const envCaps = () => ({
  maxPerTradeBnb: envNum('MAX_BNB_PER_TRADE', 0.1),
  maxDailySpendBnb: envNum('MAX_DAILY_SPEND_BNB', 1),
  maxDailyLossBnb: envNum('MAX_DAILY_LOSS_BNB', 0.5),
});

/** Last saved override, kept in memory (one api process) so other routes can read the sizes synchronously. */
let saved: TradeSizes = {};
let savedMeta: { by: string; at: number } | null = null;

/** The sizes in force now (Scout caps in /scout/meta use this). */
export const tradeSizesNow = (): EffectiveSizes => effectiveSizes(envSizes(), saved, envCaps().maxPerTradeBnb);

/** PUT body: a number sets a size, null puts it back to .env, a missing key leaves it as is. */
const size = z.number().finite().min(MIN_TRADE_BNB).max(100).nullable();
const PutBody = z
  .object({ liveBnb: size, paperBnb: size, scoutMaxBnb: size, scoutAutoBnb: size, scoutMaxOpen: z.number().int().min(1).max(MAX_SCOUT_OPEN).nullable(), scoutMinHolders: z.number().int().min(1).max(MAX_SCOUT_MIN_HOLDERS).nullable() })
  .partial()
  .strict();

export type SettingsDeps = { db: Db | undefined; redis: Redis | undefined; token: string | undefined };

export function registerSettings(app: FastifyInstance, deps: SettingsDeps): void {
  const { guard, audit, who } = controlKit(deps);

  const load = async () => {
    if (!deps.db) return;
    const rows = await deps.db.select().from(schema.config).where(eq(schema.config.key, TRADE_SIZES_KEY)).limit(1);
    saved = parseTradeSizes(rows[0]?.value ?? null);
    savedMeta = rows[0] ? { by: rows[0].updatedBy, at: rows[0].updatedAt.getTime() } : null;
  };
  void load().catch((e: Error) => console.warn(`[api] trade sizes not loaded: ${e.message.split('\n')[0]}`));

  const view = () => ({
    effective: tradeSizesNow(),
    defaults: envSizes(),
    saved,
    env: TRADE_SIZE_ENV,
    caps: envCaps(),
    minBnb: MIN_TRADE_BNB,
    maxScoutOpen: MAX_SCOUT_OPEN,
    maxScoutMinHolders: MAX_SCOUT_MIN_HOLDERS,
    updatedBy: savedMeta?.by ?? null,
    updatedAt: savedMeta?.at ?? null,
  });

  app.get('/settings/trade-sizes', async () => {
    await load().catch(() => {});
    return view();
  });

  const save = async (next: TradeSizes, by: string) => {
    const before = saved;
    if (!deps.db) throw new Error('database not configured');
    const row = { value: next as never, updatedBy: by, updatedAt: new Date() };
    await deps.db.insert(schema.config).values({ key: TRADE_SIZES_KEY, ...row }).onDuplicateKeyUpdate({ set: row });
    saved = next;
    savedMeta = { by, at: Date.now() };
    audit(TRADE_SIZES_KEY, before, next, by);
    // the engine applies it to the next buy; when it is down it loads the saved sizes at start
    const r = await sendCommand(deps.redis!, { cmd: 'trade-sizes', sizes: next, by });
    return { ...view(), engine: r.ok ? r.message : `saved; the engine picks it up when it starts (${r.message})`, applied: r.ok };
  };

  app.put('/settings/trade-sizes', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const b = PutBody.safeParse(req.body ?? {});
    if (!b.success)
      return reply.code(400).send({ error: `each size must be a number of BNB, at least ${MIN_TRADE_BNB}; Scout max open a whole number 1–${MAX_SCOUT_OPEN}; Scout min holders 1–${MAX_SCOUT_MIN_HOLDERS}; or null for the .env value` });
    await load().catch(() => {});
    const next: TradeSizes = { ...saved };
    for (const k of TRADE_SIZE_KEYS) {
      const v = b.data[k];
      if (v === null) delete next[k];
      else if (v !== undefined) next[k] = v;
    }
    const parsed = TradeSizes.safeParse(next);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid sizes' });
    const err = checkTradeSizes(envSizes(), parsed.data, envCaps().maxPerTradeBnb);
    if (err) return reply.code(400).send({ error: err });
    try {
      return await save(parsed.data, who(req));
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message.split('\n')[0] });
    }
  });

  app.delete('/settings/trade-sizes', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    try {
      return await save({}, who(req));
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message.split('\n')[0] });
    }
  });
}
