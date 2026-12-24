/**
 * Phase 5 read routes: paper positions, PnL and skip analytics.
 * - GET /positions?status=open|closed|trapped&limit=&lane=   newest first
 *   lane: real (default) = the paper book; shadow = what-if lanes on skipped launches; all
 *   demo=<shadow lane>: demo mode's book instead: that lane plus the PAPER Scout positions
 * - GET /positions/:id                                  one position with its trades
 * - GET /pnl?hours=24&lane=                             realized + open PnL, by profile and exit reason
 * - GET /skips?hours=24                                 why launches were skipped, and what they did after
 * WS: engine `lh:positions` snapshots are forwarded as { type: 'position', position }.
 */
import { schema, type Db } from '@lh/db';
import { and, desc, eq, gte, inArray, isNull, like, notLike, or, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { DemoLaneSchema, SellOrderSpec, type DemoLane, type SellOrder } from '@lh/shared';
import { z } from 'zod';

export const POSITIONS_CHANNEL = 'lh:positions';

export type PositionRow = {
  id: string;
  launchId: string | null;
  mode: 'PAPER' | 'LIVE';
  profile: string | null;
  token: string;
  symbol: string | null;
  pool: string;
  status: 'open' | 'closing' | 'closed' | 'trapped';
  costBnb: number;
  gasBnb: number;
  proceedsBnb: number;
  /** Realized for closed/trapped; for open = proceeds so far + mark of the open tokens − cost − gas. */
  pnlBnb: number;
  pnlPct: number;
  openFraction: number;
  buyTaxBps: number | null;
  sellTaxBps: number | null;
  lastMultiple: number | null;
  peakMultiple: number | null;
  rungsHit: number;
  exitReason: string | null;
  /** Scout positions: who runs the exits (manual = only emergency exits) and what opened it */
  exitMode: 'manual' | 'auto' | null;
  entryTrigger: 'manual' | 'auto' | null;
  /** Scout positions: the owner's sell orders (time / % gain / price) */
  sellOrders: SellOrder[];
  /** last pool price of one token in USD (live updates only) */
  priceUsd: number | null;
  /** website / X / Telegram from Scout (when the token was scouted) and always a DexScreener chart link */
  links?: TokenLinks;
  openedAt: string;
  closedAt: string | null;
  updatedAt: string | null;
};

const bnb = (wei: string | bigint | null | undefined) => (wei === null || wei === undefined ? 0 : Number(BigInt(wei)) / 1e18);

function rowOf(p: {
  id: string;
  launchId: string | null;
  mode?: string | null;
  profile: string | null;
  token: string;
  symbol: string | null;
  pool: string;
  status: PositionRow['status'];
  qty: string;
  qtyOpen: string | null;
  costQuote: string;
  gasQuote: string | null;
  proceedsQuote: string | null;
  buyTaxBps: number | null;
  sellTaxBps: number | null;
  lastMultiple: number | null;
  peakMultiple: number | null;
  rungsHit: number | null;
  exitReason: string | null;
  exitMode?: string | null;
  entryTrigger?: string | null;
  tpPlan?: unknown;
  priceUsd?: number | null;
  openedAt: Date;
  closedAt: Date | null;
  updatedAt: Date | null;
}): PositionRow {
  const cost = bnb(p.costQuote);
  const gas = bnb(p.gasQuote);
  const proceeds = bnb(p.proceedsQuote);
  const qty0 = BigInt(p.qty);
  const open = p.status === 'open' ? BigInt(p.qtyOpen ?? p.qty) : 0n;
  const openFraction = qty0 > 0n ? Number((open * 1_000_000n) / qty0) / 1_000_000 : 0;
  const mark = p.status === 'open' ? cost * openFraction * (p.lastMultiple ?? 0) : 0;
  const pnl = proceeds + mark - cost - gas;
  return {
    id: p.id,
    launchId: p.launchId,
    mode: p.mode === 'LIVE' ? 'LIVE' : 'PAPER',
    profile: p.profile,
    token: p.token,
    symbol: p.symbol,
    pool: p.pool,
    status: p.status,
    costBnb: cost,
    gasBnb: gas,
    proceedsBnb: proceeds,
    pnlBnb: pnl,
    pnlPct: cost > 0 ? (pnl / cost) * 100 : 0,
    openFraction,
    buyTaxBps: p.buyTaxBps,
    sellTaxBps: p.sellTaxBps,
    lastMultiple: p.lastMultiple,
    peakMultiple: p.peakMultiple,
    rungsHit: p.rungsHit ?? 0,
    exitReason: p.exitReason,
    exitMode: p.exitMode === 'manual' || p.exitMode === 'auto' ? p.exitMode : null,
    entryTrigger: p.entryTrigger === 'manual' || p.entryTrigger === 'auto' ? p.entryTrigger : null,
    sellOrders: ordersOf(p.tpPlan),
    priceUsd: p.priceUsd ?? ((p.tpPlan as { priceUsd?: unknown } | null)?.priceUsd as number | null | undefined) ?? null,
    openedAt: p.openedAt.toISOString(),
    closedAt: p.closedAt?.toISOString() ?? null,
    updatedAt: p.updatedAt?.toISOString() ?? null,
  };
}

/** positions.tp_plan.orders (engine) → sell orders; anything malformed is dropped. */
function ordersOf(v: unknown): SellOrder[] {
  const list = (v as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(list)) return [];
  return list.filter((o): o is SellOrder => !!o && typeof o === 'object' && typeof (o as SellOrder).id === 'string' && SellOrderSpec.safeParse(o).success);
}

/** Engine snapshot (lh:positions) → PositionRow. */
export function positionMsg(m: Record<string, unknown>): PositionRow {
  const s = (k: string) => (m[k] === null || m[k] === undefined ? null : String(m[k]));
  const n = (k: string) => (typeof m[k] === 'number' && Number.isFinite(m[k]) ? (m[k] as number) : null);
  const at = (k: string) => (typeof m[k] === 'number' ? new Date(m[k] as number) : null);
  return rowOf({
    id: String(m.id),
    launchId: s('launchId'),
    mode: s('mode'),
    profile: s('profile'),
    token: String(m.token),
    symbol: s('symbol'),
    pool: String(m.pair),
    status: (m.status as PositionRow['status']) ?? 'open',
    qty: s('qty0') ?? '0',
    qtyOpen: s('qtyOpen'),
    costQuote: s('costWei') ?? '0',
    gasQuote: s('gasWei'),
    proceedsQuote: s('proceedsWei'),
    buyTaxBps: n('buyTaxBps'),
    sellTaxBps: n('sellTaxBps'),
    lastMultiple: n('lastMultiple'),
    peakMultiple: n('peakMultiple'),
    rungsHit: n('rungsHit'),
    exitReason: s('exitReason'),
    exitMode: s('exitMode'),
    entryTrigger: s('entryTrigger'),
    tpPlan: { orders: m.sellOrders },
    priceUsd: n('priceUsd'),
    openedAt: at('openedAt') ?? new Date(),
    closedAt: at('closedAt'),
    updatedAt: new Date(),
  });
}

const Lane = z.enum(['real', 'shadow', 'all']).default('real');
const Hours = z.object({ hours: z.coerce.number().positive().max(24 * 90).default(24), lane: Lane, demo: DemoLaneSchema.optional() });

/** Shadow lanes are stored with profile `shadow-*`. */
export function laneWhere(lane: z.infer<typeof Lane>, demo?: DemoLane): SQL | undefined {
  const p = schema.positions.profile;
  if (demo) return or(eq(p, demo), and(eq(p, 'scout'), eq(schema.positions.mode, 'PAPER')));
  if (lane === 'shadow') return like(p, 'shadow-%');
  if (lane === 'real') return or(isNull(p), notLike(p, 'shadow-%'));
  return undefined;
}

/**
 * On-chain hashes for LIVE positions: the entry buy (its order row, so positions saved before the
 * entry trade was recorded still have it) and every sell, oldest first. PAPER positions have none.
 */
export type TokenLinks = { websites: string[]; x: string[]; telegram: string[]; dexscreener: string };

const https = (u: unknown): u is string => typeof u === 'string' && /^https:\/\//i.test(u) && u.length < 400;
const list = (v: unknown) => (Array.isArray(v) ? v.filter(https).slice(0, 3) : []);

/**
 * Links per token: the Scout links (DexScreener data, untrusted: https only), the owner's "found by hand" face
 * link first, and a DexScreener chart for every token (the token page lists its pairs).
 */
async function linksOf(db: Db, tokens: string[]): Promise<Map<string, TokenLinks>> {
  const out = new Map<string, TokenLinks>();
  const uniq = [...new Set(tokens.map((t) => t.toLowerCase()))];
  for (const t of uniq) out.set(t, { websites: [], x: [], telegram: [], dexscreener: `https://dexscreener.com/bsc/${t}` });
  if (!uniq.length) return out;
  const st = schema.scoutTokens;
  const rows = await db
    .select({ token: st.token, links: st.links, face: st.faceManual })
    .from(st)
    .where(inArray(st.token, uniq))
    .catch(() => []);
  for (const r of rows) {
    const l = out.get(r.token.toLowerCase());
    if (!l) continue;
    const v = (r.links ?? {}) as Record<string, unknown>;
    l.websites = list(v.websites);
    l.x = list(v.x);
    l.telegram = list(v.telegram);
    if (https(v.dexscreener)) l.dexscreener = v.dexscreener;
    const f = r.face as { url?: unknown; kind?: string } | null;
    if (f && https(f.url)) {
      const k = f.kind === 'x' ? 'x' : f.kind === 'telegram' ? 'telegram' : 'websites';
      if (!l[k].includes(f.url)) l[k] = [f.url, ...l[k]];
    }
  }
  return out;
}

async function withTxs(db: Db, rows: (typeof schema.positions.$inferSelect)[]): Promise<(PositionRow & { entryTx: string | null; exitTxs: string[] })[]> {
  const live = rows.filter((r) => r.mode === 'LIVE');
  const orders = live.length
    ? await db.select({ id: schema.orders.id, tx: schema.orders.txHash }).from(schema.orders).where(inArray(schema.orders.id, live.map((r) => r.entryOrder).filter((x): x is string => !!x)))
    : [];
  const sells = live.length
    ? await db
        .select({ pos: schema.trades.positionId, tx: schema.trades.txHash })
        .from(schema.trades)
        .where(and(inArray(schema.trades.positionId, live.map((r) => r.id)), eq(schema.trades.side, 'sell')))
        .orderBy(schema.trades.createdAt)
    : [];
  const entry = new Map(orders.map((o) => [o.id, o.tx]));
  const links = await linksOf(db, rows.map((r) => r.token));
  return rows.map((r) => ({
    ...rowOf(r),
    links: links.get(r.token.toLowerCase())!,
    entryTx: (r.entryOrder && entry.get(r.entryOrder)) || null,
    exitTxs: sells.filter((s) => s.pos === r.id && s.tx).map((s) => s.tx!),
  }));
}

export function registerTrading(app: FastifyInstance, db: Db | undefined): void {
  const need = () => {
    if (!db) throw Object.assign(new Error('database not configured'), { statusCode: 503 });
    return db;
  };

  app.get('/positions', async (req) => {
    const q = z
      .object({ status: z.enum(['open', 'closed', 'trapped']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100), lane: Lane, demo: DemoLaneSchema.optional() })
      .parse(req.query);
    const rows = await need()
      .select()
      .from(schema.positions)
      .where(and(q.status ? eq(schema.positions.status, q.status) : undefined, laneWhere(q.lane, q.demo)))
      .orderBy(desc(schema.positions.openedAt))
      .limit(q.limit);
    return { positions: await withTxs(need(), rows) };
  });

  app.get<{ Params: { id: string } }>('/positions/:id', async (req, reply) => {
    const d = need();
    const [p] = await d.select().from(schema.positions).where(eq(schema.positions.id, req.params.id)).limit(1);
    if (!p) return reply.code(404).send({ error: 'not found' });
    const trades = await d.select().from(schema.trades).where(eq(schema.trades.positionId, p.id)).orderBy(schema.trades.createdAt);
    return {
      position: (await withTxs(d, [p]))[0]!,
      trades: trades.map((t) => ({
        id: t.id,
        side: t.side,
        quoteBnb: bnb(t.quoteAmt),
        gasBnb: bnb(t.gasQuote),
        multiple: t.multiple,
        block: t.block?.toString() ?? null,
        reason: t.reason,
        detail: t.detail,
        txHash: t.txHash,
        at: t.createdAt.toISOString(),
      })),
    };
  });

  app.get('/pnl', async (req) => {
    const { hours, lane, demo } = Hours.parse(req.query);
    const since = new Date(Date.now() - hours * 3_600_000);
    const rows = (await need().select().from(schema.positions).where(and(gte(schema.positions.openedAt, since), laneWhere(lane, demo)))).map(rowOf);
    const closed = rows.filter((r) => r.status !== 'open');
    const open = rows.filter((r) => r.status === 'open');
    const group = (key: (r: PositionRow) => string) => {
      const m = new Map<string, { n: number; wins: number; pnlBnb: number; costBnb: number }>();
      for (const r of closed) {
        const k = key(r);
        const g = m.get(k) ?? { n: 0, wins: 0, pnlBnb: 0, costBnb: 0 };
        g.n++;
        if (r.pnlBnb > 0) g.wins++;
        g.pnlBnb += r.pnlBnb;
        g.costBnb += r.costBnb;
        m.set(k, g);
      }
      return Object.fromEntries(m);
    };
    const sum = (xs: PositionRow[], f: (r: PositionRow) => number) => xs.reduce((s, r) => s + f(r), 0);
    const holdMin = closed.filter((r) => r.closedAt).map((r) => (Date.parse(r.closedAt!) - Date.parse(r.openedAt)) / 60_000);
    return {
      hours,
      lane,
      closed: closed.length,
      wins: closed.filter((r) => r.pnlBnb > 0).length,
      realizedBnb: sum(closed, (r) => r.pnlBnb),
      gasBnb: sum(rows, (r) => r.gasBnb),
      spentBnb: sum(rows, (r) => r.costBnb),
      open: open.length,
      unrealizedBnb: sum(open, (r) => r.pnlBnb),
      avgHoldMin: holdMin.length ? holdMin.reduce((a, b) => a + b, 0) / holdMin.length : null,
      best: closed.reduce<PositionRow | null>((b, r) => (!b || r.pnlBnb > b.pnlBnb ? r : b), null),
      worst: closed.reduce<PositionRow | null>((b, r) => (!b || r.pnlBnb < b.pnlBnb ? r : b), null),
      byProfile: group((r) => r.profile ?? '?'),
      byExit: group((r) => (r.exitReason?.startsWith('manual: recovery') ? 'recovered' : (r.exitReason ?? '?').split(':')[0]!)),
    };
  });

  app.get('/skips', async (req) => {
    const { hours } = Hours.parse(req.query);
    const since = new Date(Date.now() - hours * 3_600_000);
    const v = schema.verdicts;
    const c = schema.launchChecks;
    const rows = await need()
      .select({ pass: v.pass, reasons: v.hardFails, lp: c.lpStatus, launch: c.priceLaunch, max: c.priceMax })
      .from(v)
      .innerJoin(schema.launches, eq(schema.launches.id, v.launchId))
      .leftJoin(c, eq(c.launchId, v.launchId))
      .where(gte(schema.launches.detectedAt, since));
    const by = new Map<string, { n: number; reached2x: number; rugged: number }>();
    let entered = 0;
    for (const r of rows) {
      if (r.pass) {
        entered++;
        continue;
      }
      const reached = r.launch !== null && r.max !== null && r.launch > 0 && r.max >= r.launch * 2;
      const rugged = r.lp === 'removed' || r.lp === 'drained';
      // the first reason is the deciding one (finals come first)
      const k = r.reasons[0] ?? 'unknown';
      const g = by.get(k) ?? { n: 0, reached2x: 0, rugged: 0 };
      g.n++;
      if (reached) g.reached2x++;
      if (rugged) g.rugged++;
      by.set(k, g);
    }
    return {
      hours,
      evaluated: rows.length,
      entered,
      reasons: [...by.entries()].map(([reason, g]) => ({ reason, ...g })).sort((a, b) => b.n - a.n),
    };
  });
}
