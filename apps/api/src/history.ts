// A user's EarlyBird trade history, from the engine's event index (eb_events). Served by the API because
// public BSC RPCs keep only ~37 h of logs: the browser can't read older history from the chain.
// The data is the contract's public events (anyone can read them on BscScan), so the route is open.
import { schema, type Db } from '@lh/db';
import { and, eq, inArray, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export type EventRow = { executor: string; event: string; lotId: bigint | null; token: string | null; txHash: string; block: bigint; args: Record<string, string | boolean | number> };

export type HistoryLot = {
  executor: string;
  lotId: string;
  token: string | null;
  usdtIn: string;
  usdtOut: string;
  deferred: string;
  abandoned: boolean;
  joinedTx: string;
  joinedBlock: string;
  /** the bot's position for this buy (orders.tx_hash = joinedTx), for the read-only position page */
  positionId?: string | null;
};

const big = (v: unknown) => {
  try {
    return BigInt(String(v ?? '0'));
  } catch {
    return 0n;
  }
};

/** Same rules as the dashboard's old chain read: Joined = USDT in, Paid/PayoutDeferred = out, Abandoned = written off. */
export function aggregate(mine: EventRow[], bought: EventRow[]): HistoryLot[] {
  const lots = new Map<string, { executor: string; lotId: bigint; token: string | null; usdtIn: bigint; usdtOut: bigint; deferred: bigint; abandoned: boolean; joinedTx: string; joinedBlock: bigint }>();
  const k = (e: EventRow) => `${e.executor}:${e.lotId}`;
  for (const e of mine) {
    if (e.event !== 'Joined' || e.lotId === null) continue;
    const r = lots.get(k(e)) ?? { executor: e.executor, lotId: e.lotId, token: null, usdtIn: 0n, usdtOut: 0n, deferred: 0n, abandoned: false, joinedTx: e.txHash, joinedBlock: e.block };
    r.usdtIn += big(e.args.usdtIn);
    lots.set(k(e), r);
  }
  for (const e of mine) {
    const r = e.lotId === null ? undefined : lots.get(k(e));
    if (!r) continue;
    if (e.event === 'Paid') r.usdtOut += big(e.args.usdt);
    else if (e.event === 'PayoutDeferred') {
      r.usdtOut += big(e.args.usdt);
      r.deferred += big(e.args.usdt);
    } else if (e.event === 'Abandoned') r.abandoned = true;
  }
  for (const e of bought) {
    const r = lots.get(k(e));
    if (r && e.token) r.token = e.token;
  }
  return [...lots.values()]
    .sort((a, b) => (a.joinedBlock === b.joinedBlock ? (a.lotId < b.lotId ? 1 : -1) : a.joinedBlock < b.joinedBlock ? 1 : -1))
    .map((r) => ({ ...r, lotId: r.lotId.toString(), usdtIn: r.usdtIn.toString(), usdtOut: r.usdtOut.toString(), deferred: r.deferred.toString(), joinedBlock: r.joinedBlock.toString() }));
}

const Params = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) });
const Query = z.object({ chainId: z.coerce.number().int().positive().default(56) });

export function registerHistory(app: FastifyInstance, db: Db | undefined): void {
  app.get('/users/:address/history', async (req, reply) => {
    if (!db) return reply.code(503).send({ error: 'database not configured' });
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'address must be 0x + 40 hex' });
    const { chainId } = Query.parse(req.query);
    const user = p.data.address.toLowerCase();
    const cols = { executor: schema.ebEvents.executor, event: schema.ebEvents.event, lotId: schema.ebEvents.lotId, token: schema.ebEvents.token, txHash: schema.ebEvents.txHash, block: schema.ebEvents.block, args: schema.ebEvents.args };
    const mine = await db
      .select(cols)
      .from(schema.ebEvents)
      .where(and(eq(schema.ebEvents.chainId, chainId), eq(schema.ebEvents.user, user), inArray(schema.ebEvents.event, ['Joined', 'Paid', 'PayoutDeferred', 'Abandoned'])));
    const ids = [...new Set(mine.filter((e) => e.event === 'Joined' && e.lotId !== null).map((e) => e.lotId as bigint))];
    const bought = ids.length
      ? await db.select(cols).from(schema.ebEvents).where(and(eq(schema.ebEvents.chainId, chainId), eq(schema.ebEvents.event, 'Bought'), inArray(schema.ebEvents.lotId, ids)))
      : [];
    // how far the engine has indexed (config rows eb.events.<chain>.<executor>)
    const pos = await db.select().from(schema.config).where(like(schema.config.key, `eb.events.${chainId}.%`));
    const indexedTo = pos.map((r) => big((r.value as { scannedTo?: string } | null)?.scannedTo)).reduce((a, b) => (b > a ? b : a), 0n);
    const lots = aggregate(mine as EventRow[], bought as EventRow[]);
    const txs = [...new Set(lots.map((l) => l.joinedTx).filter(Boolean))];
    if (txs.length) {
      const rows = await db
        .select({ id: schema.positions.id, tx: schema.orders.txHash })
        .from(schema.orders)
        .innerJoin(schema.positions, eq(schema.positions.entryOrder, schema.orders.id))
        .where(inArray(schema.orders.txHash, txs));
      const byTx = new Map(rows.map((r) => [String(r.tx).toLowerCase(), r.id]));
      for (const l of lots) l.positionId = byTx.get(l.joinedTx.toLowerCase()) ?? null;
    }
    return { chainId, user, indexedTo: indexedTo.toString(), lots };
  });
}
