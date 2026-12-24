/**
 * LaunchHunter API (read-only for now; spec 7.9).
 * - GET /health             API + DB + Redis + engine heartbeat
 * - GET /launches           history from MariaDB (filters: source, ownership, safety, before, limit)
 * - GET /launches/stats     counts per source for 1h / 24h
 * - GET /launches/:id       one launch with its raw event
 * - GET /positions, /positions/:id, /pnl, /skips   paper trading (see trading.ts)
 * - WS  /ws                 live `launch`, `ownership`, `check`, `position` and `health` messages (Redis lh:events, lh:ownership, lh:checks, lh:positions, lh:health)
 *
 * - /control, /control/kill|resume, POST /positions/:id/sell|emergency   (control.ts, Bearer API_TOKEN)
 *
 * Reads have no auth yet: the server binds to 127.0.0.1 and is reached through the dashboard's nginx.
 * Every write needs the API_TOKEN bearer token and is audited.
 */
import websocket from '@fastify/websocket';
import { schema, type Db } from '@lh/db';
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { registerControl } from './control';
import { registerBuilders } from './builders';
import { registerFlags } from './flags';
import { registerHistory } from './history';
import { registerMembers } from './members';
import { registerMarket } from './market';
import { registerScout, SCOUT_CHANNEL } from './scout';
import { registerSettings } from './settings';
import { POSITIONS_CHANNEL, positionMsg, registerTrading } from './trading';

export const LAUNCH_CHANNEL = 'lh:events';
export const HEALTH_KEY = 'lh:health';
export const OWNERSHIP_CHANNEL = 'lh:ownership';
export const CHECKS_CHANNEL = 'lh:checks';
/** LP lock shorter than this is not "safe" (keep in step with apps/web/src/lib/safety.ts). */
export const MIN_LOCK_DAYS = 30;

const SOURCES = ['v2', 'v3', 'infinity-cl', 'infinity-bin', 'fourmeme-grad', 'flap-grad', 'trading-enabled', 'mempool'] as const;

const OWNERSHIP = ['renounced', 'owned', 'none', 'unknown'] as const;
/** `ownerless` = renounced or no owner getter at all; `pending` = not checked yet. */
const OWNERSHIP_FILTERS = [...OWNERSHIP, 'ownerless', 'pending'] as const;

const listQuery = z.object({
  source: z.enum(SOURCES).optional(),
  ownership: z.enum(OWNERSHIP_FILTERS).optional(),
  /** safe = ownerless + no mint + not upgradeable + LP burned or locked >= MIN_LOCK_DAYS + pool not drained; rugged = LP removed or pool drained. */
  safety: z.enum(['safe', 'risky', 'rugged', 'pending']).optional(),
  /** ISO time: only launches detected before this (pagination). */
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export type LaunchRow = {
  id: string;
  chainId: number;
  source: string;
  token: string;
  quote: string;
  pool: string;
  hooks: string | null;
  deployer: string | null;
  /** origin trace (risk/origin.ts): who funded the creator, who added LP, which launcher made it */
  funder?: string | null;
  lpAdder?: string | null;
  launcher?: string | null;
  liquidityQuote: string | null;
  block: string | null;
  txHash: string | null;
  detectedAt: string;
  notes: string[];
  ownership: OwnershipRow | null;
  checks: ChecksRow | null;
};

export type ChecksRow = {
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  checkedAt: string;
  n: number;
  mint: 'yes' | 'function' | 'no' | 'unknown';
  mintBy: string | null;
  upgradeable: boolean | null;
  lp: 'burned' | 'locked' | 'partly-locked' | 'dev-held' | 'moved' | 'removed' | 'drained' | 'unknown';
  supplyForged: boolean | null;
  knownScam: boolean | null;
  lpBurnedBps: number | null;
  lpLockedBps: number | null;
  lpDevBps: number | null;
  lpLocker: string | null;
  /** ISO; '9999-12-31…' = effectively forever. */
  lpUnlockAt: string | null;
  priceLaunch: number | null;
  priceNow: number | null;
  priceMax: number | null;
  mcapNow: number | null;
  liqNow: number | null;
  liqMax: number | null;
};

export type OwnershipRow = {
  status: (typeof OWNERSHIP)[number];
  owner: string | null;
  method: string | null;
  checkedAt: string;
  renouncedAt: string | null;
};

type DbLaunch = typeof schema.launches.$inferSelect;
type DbOwnership = typeof schema.tokenOwnership.$inferSelect;
type DbChecks = typeof schema.launchChecks.$inferSelect;

function toChecks(c: DbChecks | null | undefined): ChecksRow | null {
  if (!c) return null;
  return {
    name: c.tokenName,
    symbol: c.tokenSymbol,
    decimals: c.tokenDecimals,
    checkedAt: c.checkedAt.toISOString(),
    n: c.nChecks,
    mint: c.mintStatus,
    mintBy: c.mintBy,
    upgradeable: c.upgradeable,
    lp: c.lpStatus,
    lpBurnedBps: c.lpBurnedBps,
    lpLockedBps: c.lpLockedBps,
    lpDevBps: c.lpDevBps,
    lpLocker: c.lpLocker,
    supplyForged: c.supplyForged,
    knownScam: c.knownScam,
    lpUnlockAt: c.lpUnlockAt?.toISOString() ?? null,
    priceLaunch: c.priceLaunch,
    priceNow: c.priceNow,
    priceMax: c.priceMax,
    mcapNow: c.mcapNow,
    liqNow: c.liqNow,
    liqMax: c.liqMax,
  };
}

/** Engine LaunchCheck JSON (lh:checks) → the row shape. */
export function checkMsg(m: Record<string, unknown>): { launchId: string; checks: ChecksRow } {
  const num = (k: string) => (typeof m[k] === 'number' && Number.isFinite(m[k]) ? (m[k] as number) : null);
  const unlock = num('lpUnlockAt');
  return {
    launchId: String(m.launchId),
    checks: {
      name: typeof m.name === 'string' ? m.name : null,
      symbol: typeof m.symbol === 'string' ? m.symbol : null,
      decimals: num('decimals'),
      checkedAt: new Date(num('checkedAt') ?? Date.now()).toISOString(),
      n: num('n') ?? 0,
      mint: (m.mint as ChecksRow['mint']) ?? 'unknown',
      mintBy: typeof m.mintBy === 'string' ? m.mintBy : null,
      upgradeable: typeof m.upgradeable === 'boolean' ? m.upgradeable : null,
      lp: (m.lp as ChecksRow['lp']) ?? 'unknown',
      lpBurnedBps: num('lpBurnedBps'),
      lpLockedBps: num('lpLockedBps'),
      lpDevBps: num('lpDevBps'),
      lpLocker: typeof m.lpLocker === 'string' ? m.lpLocker : null,
      supplyForged: typeof m.supplyForged === 'boolean' ? m.supplyForged : null,
      knownScam: typeof m.knownScam === 'boolean' ? m.knownScam : null,
      lpUnlockAt: unlock === null ? null : unlock >= Number.MAX_SAFE_INTEGER ? '9999-12-31T00:00:00.000Z' : new Date(unlock).toISOString(),
      priceLaunch: num('priceLaunch'),
      priceNow: num('priceNow'),
      priceMax: num('priceMax'),
      mcapNow: num('mcapNow'),
      liqNow: num('liqNow'),
      liqMax: num('liqMax'),
    },
  };
}

function toOwnership(o: DbOwnership | null | undefined): OwnershipRow | null {
  if (!o) return null;
  return {
    status: o.status,
    owner: o.owner,
    method: o.method,
    checkedAt: o.checkedAt.toISOString(),
    renouncedAt: o.renouncedAt?.toISOString() ?? null,
  };
}

export function toRow(r: DbLaunch, o?: DbOwnership | null, c?: DbChecks | null): LaunchRow {
  const raw = (r.raw ?? {}) as { notes?: unknown };
  return {
    id: r.id,
    chainId: r.chainId,
    source: r.source,
    token: r.token,
    quote: r.quote,
    pool: r.pool,
    hooks: r.hooks,
    deployer: r.deployer,
    funder: r.funder,
    lpAdder: r.lpAdder,
    launcher: r.launcher,
    liquidityQuote: r.liquidityQuote,
    block: r.block === null ? null : r.block.toString(),
    txHash: r.txHash,
    detectedAt: r.detectedAt.toISOString(),
    notes: Array.isArray(raw.notes) ? (raw.notes as string[]) : [],
    ownership: toOwnership(o),
    checks: toChecks(c),
  };
}

/** Raw engine event (serializeLaunch output) → the same row shape the REST routes return. */
export function eventToRow(e: Record<string, unknown>): LaunchRow {
  const s = (k: string) => (typeof e[k] === 'string' ? (e[k] as string) : null);
  return {
    id: String(e.id),
    chainId: Number(e.chainId),
    source: String(e.source),
    token: String(e.token).toLowerCase(),
    quote: String(e.quote).toLowerCase(),
    pool: String(e.pool).toLowerCase(),
    hooks: s('hooks')?.toLowerCase() ?? null,
    deployer: s('deployer')?.toLowerCase() ?? null,
    liquidityQuote: s('liquidityQuote'),
    block: s('block'),
    txHash: s('txHash'),
    detectedAt: new Date().toISOString(),
    notes: Array.isArray(e.notes) ? (e.notes as string[]) : [],
    ownership: null, // the engine checks right after detection and pushes `ownership` / `check` messages
    checks: null,
  };
}

/** Engine ownership message → `{ token, ownership }` for the dashboard. */
export function ownershipMsg(m: Record<string, unknown>): { token: string; ownership: OwnershipRow } {
  const status = OWNERSHIP.includes(m.status as never) ? (m.status as OwnershipRow['status']) : 'unknown';
  const checkedAt = new Date(Number(m.checkedAt) || Date.now()).toISOString();
  return {
    token: String(m.token).toLowerCase(),
    ownership: {
      status,
      owner: typeof m.owner === 'string' ? m.owner : null,
      method: typeof m.method === 'string' ? m.method : null,
      checkedAt,
      renouncedAt: status === 'renounced' ? checkedAt : null,
    },
  };
}

function withOwnership(db: Db) {
  return db
    .select()
    .from(schema.launches)
    .leftJoin(
      schema.tokenOwnership,
      and(eq(schema.tokenOwnership.chainId, schema.launches.chainId), eq(schema.tokenOwnership.token, schema.launches.token)),
    )
    .leftJoin(schema.launchChecks, eq(schema.launchChecks.launchId, schema.launches.id));
}

export type AppDeps = {
  db: Db | undefined;
  /** Command connection (GET health). */
  redis: Redis | undefined;
  /** Dedicated subscriber connection (a subscribed ioredis client can't run other commands). */
  sub: Redis | undefined;
  /** Bearer token for the control routes (API_TOKEN); unset = control disabled. */
  apiToken?: string;
  logger?: boolean;
};

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false });
  await app.register(websocket);

  const readHealth = async () => {
    let engine: Record<string, unknown> | null = null;
    let redisOk = false;
    if (deps.redis) {
      try {
        const v = await deps.redis.get(HEALTH_KEY);
        redisOk = true;
        engine = v ? (JSON.parse(v) as Record<string, unknown>) : null;
      } catch {
        redisOk = false;
      }
    }
    let dbOk = false;
    if (deps.db) {
      try {
        await deps.db.execute(sql`SELECT 1`);
        dbOk = true;
      } catch {
        dbOk = false;
      }
    }
    return { api: true, db: dbOk, redis: redisOk, engine, at: Date.now() };
  };

  app.get('/health', async () => readHealth());

  app.get('/launches', async (req, reply) => {
    if (!deps.db) return reply.code(503).send({ error: 'database not configured' });
    const q = listQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid query', fields: q.error.issues.map((i) => i.path.join('.')) });
    const { source, ownership, safety, before, limit } = q.data;
    const st = schema.tokenOwnership.status;
    const ck = schema.launchChecks;
    const safeSql = sql`(${st} IN ('renounced','none') AND ${ck.mintStatus} = 'no' AND COALESCE(${ck.upgradeable}, 0) = 0 AND COALESCE(${ck.knownScam}, 0) = 0
      AND (${ck.lpStatus} = 'burned' OR (${ck.lpStatus} = 'locked' AND ${ck.lpUnlockAt} >= NOW() + INTERVAL ${sql.raw(String(MIN_LOCK_DAYS))} DAY)))`;
    const safetySql =
      safety === 'safe'
        ? safeSql
        : safety === 'rugged'
          ? sql`${ck.lpStatus} IN ('removed','drained')`
          : safety === 'pending'
            ? sql`(${ck.launchId} IS NULL OR ${st} IS NULL)`
            : safety === 'risky'
              ? sql`(${ck.launchId} IS NOT NULL AND ${st} IS NOT NULL AND ${ck.lpStatus} NOT IN ('removed','drained') AND NOT ${safeSql})`
              : undefined;
    const where = and(
      source ? eq(schema.launches.source, source) : undefined,
      before ? lt(schema.launches.detectedAt, new Date(before)) : undefined,
      ownership === 'ownerless'
        ? inArray(st, ['renounced', 'none'])
        : ownership === 'pending'
          ? isNull(st)
          : ownership
            ? eq(st, ownership)
            : undefined,
      safetySql,
    );
    const rows = await withOwnership(deps.db).where(where).orderBy(desc(schema.launches.detectedAt)).limit(limit);
    return { launches: rows.map((r) => toRow(r.launches, r.token_ownership, r.launch_checks)) };
  });

  app.get('/launches/stats', async (_req, reply) => {
    if (!deps.db) return reply.code(503).send({ error: 'database not configured' });
    const since = (ms: number) => new Date(Date.now() - ms);
    const count = (from: Date) =>
      deps.db!
        .select({ source: schema.launches.source, n: sql<number>`COUNT(*)` })
        .from(schema.launches)
        .where(gte(schema.launches.detectedAt, from))
        .groupBy(schema.launches.source);
    const [h1, h24] = await Promise.all([count(since(3_600_000)), count(since(86_400_000))]);
    const asMap = (rows: { source: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.source, Number(r.n)]));
    return { lastHour: asMap(h1), last24h: asMap(h24) };
  });

  app.get<{ Params: { id: string } }>('/launches/:id', async (req, reply) => {
    if (!deps.db) return reply.code(503).send({ error: 'database not configured' });
    const [r] = await withOwnership(deps.db).where(eq(schema.launches.id, req.params.id)).limit(1);
    if (!r) return reply.code(404).send({ error: 'not found' });
    return { launch: toRow(r.launches, r.token_ownership, r.launch_checks), raw: r.launches.raw };
  });

  // ---- live channel: one Redis subscription fanned out to every socket ----
  const sockets = new Set<{ send: (s: string) => void; readyState: number }>();
  const broadcast = (msg: unknown) => {
    const s = JSON.stringify(msg);
    for (const ws of sockets) if (ws.readyState === 1) ws.send(s);
  };
  if (deps.sub) {
    await deps.sub.subscribe(LAUNCH_CHANNEL, OWNERSHIP_CHANNEL, CHECKS_CHANNEL, POSITIONS_CHANNEL, SCOUT_CHANNEL);
    deps.sub.on('message', (ch, message) => {
      try {
        const m = JSON.parse(message) as Record<string, unknown>;
        if (ch === LAUNCH_CHANNEL) broadcast({ type: 'launch', launch: eventToRow(m) });
        else if (ch === OWNERSHIP_CHANNEL) broadcast({ type: 'ownership', ...ownershipMsg(m) });
        else if (ch === CHECKS_CHANNEL) broadcast({ type: 'check', ...checkMsg(m) });
        else if (ch === POSITIONS_CHANNEL) broadcast({ type: 'position', position: positionMsg(m) });
        else if (ch === SCOUT_CHANNEL) broadcast({ type: 'scout', scout: m });
      } catch {
        /* malformed message: skip */
      }
    });
  }
  const healthTimer = setInterval(() => {
    if (sockets.size) void readHealth().then((h) => broadcast({ type: 'health', health: h }));
  }, 5_000);
  app.addHook('onClose', async () => clearInterval(healthTimer));

  registerTrading(app, deps.db);
  registerBuilders(app, deps.db);
  registerHistory(app, deps.db);
  registerMembers(app, { db: deps.db, redis: deps.redis });
  registerMarket(app);
  registerControl(app, { db: deps.db, redis: deps.redis, token: deps.apiToken });
  registerFlags(app, { db: deps.db, token: deps.apiToken });
  registerScout(app, { db: deps.db, redis: deps.redis, token: deps.apiToken });
  registerSettings(app, { db: deps.db, redis: deps.redis, token: deps.apiToken });

  app.get('/ws', { websocket: true }, (socket) => {
    sockets.add(socket);
    void readHealth().then((h) => socket.send(JSON.stringify({ type: 'health', health: h })));
    socket.on('close', () => sockets.delete(socket));
  });

  return app;
}
