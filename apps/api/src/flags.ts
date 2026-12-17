/**
 * Red flags (docs/red-flags-study.md): patterns and wallets the engine never trades.
 *
 *   GET    /flags                 every flag + what it catches in the recorded launches (public, read-only)
 *   GET    /flags/:id/matches     the recorded launches one flag catches
 *   POST   /flags                 {kind, value, reason} or {fromToken, reason}: flag a token's whole pattern
 *                                 (kind 'name' = token symbol or name, for copycat series like P=NIS)
 *   PATCH  /flags/:id             {enabled}
 *   DELETE /flags/:id
 *
 * Writes need the API token (same as /control) and land in config_audit. The engine reloads the
 * table every 15 s, so a change acts without a restart.
 */
import { schema, type Db } from '@lh/db';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MIN_TOKEN_LEN, tokenMatches } from './control';

export type FlagDeps = { db: Db | undefined; token: string | undefined };

const ADDR = /^0x[0-9a-f]{40}$/;
const VALUE: Record<string, RegExp> = {
  suffix: /^[0-9a-f]{1,8}$/,
  code: /^0x[0-9a-f]{64}$/,
  launcher: ADDR,
  wallet: ADDR,
  token: ADDR,
  name: /^[^\p{Cc}]{1,66}$/u,
};
/** Same normalisation as the engine (risk/redflags.ts normName). */
export const normName = (s: string): string => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 66);
const Kind = z.enum(['suffix', 'code', 'launcher', 'wallet', 'token', 'name']);
const AddBody = z.union([
  z.object({ kind: Kind, value: z.string().transform(normName), reason: z.string().trim().min(3).max(200) }),
  z.object({ fromToken: z.string().trim().toLowerCase().regex(ADDR, 'not a token address'), reason: z.string().trim().min(3).max(200) }),
]);

export type L = {
  id: string; token: string; symbol: string | null; name: string | null; detected: Date; lp: string | null; forged: number | null; code: string | null;
  creator: string | null; funder: string | null; adder: string | null; launcher: string | null; trapped: number; roi: number | null;
};
type Flag = typeof schema.redFlags.$inferSelect;

/** Does this flag catch this launch? Same rules as the engine's RedFlags matcher. */
export function catches(f: Pick<Flag, 'kind' | 'value'>, l: L): boolean {
  const v = f.kind === 'name' ? normName(f.value) : f.value.toLowerCase();
  switch (f.kind) {
    case 'suffix': return l.token.endsWith(v);
    case 'token': return l.token === v;
    case 'code': return l.code === v;
    case 'launcher': return l.launcher === v;
    case 'wallet': return l.creator === v || l.funder === v || l.adder === v;
    case 'name': return (!!l.symbol && normName(l.symbol) === v) || (!!l.name && normName(l.name) === v);
  }
}

/**
 * Every launch a flag catches, by lookup instead of a flag x launch scan. With ~6k wallet flags and
 * ~12k launches a week the scan was ~70M catches() calls (51 s), and it ran on the API's only thread,
 * so /health and the control routes hung while the Flags page loaded. Same rules as catches().
 */
export function matchIndex(ls: L[]): (f: Pick<Flag, 'kind' | 'value'>) => L[] {
  const maps = { token: new Map<string, L[]>(), code: new Map<string, L[]>(), launcher: new Map<string, L[]>(), wallet: new Map<string, L[]>(), name: new Map<string, L[]>() };
  const put = (m: Map<string, L[]>, k: string | null | undefined, l: L) => {
    if (!k) return;
    const a = m.get(k);
    if (!a) m.set(k, [l]);
    else if (a[a.length - 1] !== l) a.push(l); // one launch once, even when two of its wallets match
  };
  for (const l of ls) {
    put(maps.token, l.token, l);
    put(maps.code, l.code, l);
    put(maps.launcher, l.launcher, l);
    put(maps.wallet, l.creator, l);
    put(maps.wallet, l.funder, l);
    put(maps.wallet, l.adder, l);
    const sym = l.symbol ? normName(l.symbol) : null;
    put(maps.name, sym, l);
    if (l.name && normName(l.name) !== sym) put(maps.name, normName(l.name), l);
  }
  return (f) => {
    if (f.kind === 'suffix') return ls.filter((l) => catches(f, l));
    const v = f.kind === 'name' ? normName(f.value) : f.value.toLowerCase();
    return maps[f.kind].get(v) ?? [];
  };
}

const bad = (l: L) => l.lp === 'removed' || l.lp === 'drained' || !!l.forged || Number(l.trapped) > 0;

export function registerFlags(app: FastifyInstance, deps: FlagDeps): void {
  const token = deps.token && deps.token.length >= MIN_TOKEN_LEN ? deps.token : undefined;
  const who = (req: FastifyRequest) => `dashboard@${String(req.headers['x-real-ip'] ?? req.ip).slice(0, 60)}`;
  const guard = async (req: FastifyRequest, reply: FastifyReply): Promise<Db | null> => {
    if (!deps.db) return void (await reply.code(503).send({ error: 'database not configured' })), null;
    if (!token) return void (await reply.code(503).send({ error: 'control disabled: set API_TOKEN (24+ chars) in .env and restart the api' })), null;
    if (!tokenMatches(token, req.headers.authorization)) {
      await new Promise((r) => setTimeout(r, 400));
      return void (await reply.code(401).send({ error: 'bad or missing token' })), null;
    }
    return deps.db;
  };
  const audit = (db: Db, key: string, oldValue: unknown, newValue: unknown, by: string) =>
    db
      .insert(schema.configAudit)
      .values({ key, oldValue: oldValue as never, newValue: newValue as never, changedBy: by, changedAt: new Date() })
      .catch((e: Error) => console.warn(`[api] audit write failed: ${e.message}`));

  /** Recorded launches of the last `days`, with who is behind them and how they ended. */
  const launches = async (db: Db, days: number): Promise<L[]> => {
    const [rows] = (await db.execute(sql`
      select l.id, lower(l.token) token, c.token_symbol symbol, c.token_name name, l.detected_at detected, c.lp_status lp, c.supply_forged forged, c.code_hash code,
             lower(l.deployer) creator, lower(l.funder) funder, lower(l.lp_adder) adder, lower(l.launcher) launcher,
             (select count(*) from positions p where p.launch_id = l.id and p.status = 'trapped') trapped,
             (select avg((p.proceeds_quote - p.cost_quote - p.gas_quote) / p.cost_quote) from positions p
               where p.launch_id = l.id and p.status <> 'open') roi
      from launches l left join launch_checks c on c.launch_id = l.id
      where l.detected_at >= utc_timestamp() - interval ${days} day`)) as unknown as [L[]];
    return rows;
  };
  const stats = (ls: L[]) => {
    const e = ls.filter((l) => l.roi !== null);
    return {
      launches: ls.length,
      bad: ls.filter(bad).length,
      trapped: ls.filter((l) => Number(l.trapped) > 0).length,
      entered: e.length,
      avgRoi: e.length ? e.reduce((s, l) => s + Number(l.roi), 0) / e.length : null,
    };
  };

  app.get('/flags', async (req, reply) => {
    if (!deps.db) return reply.code(503).send({ error: 'database not configured' });
    const days = z.coerce.number().int().min(1).max(30).default(7).parse((req.query as { days?: string }).days);
    const [flags, ls] = await Promise.all([deps.db.select().from(schema.redFlags), launches(deps.db, days)]);
    const matchesOf = matchIndex(ls);
    const per = flags.map((f) => ({ f, ms: matchesOf(f) }));
    const caught = new Set<string>();
    for (const { f, ms } of per) if (f.enabled) for (const l of ms) caught.add(l.id);
    return {
      days,
      totals: { launches: ls.length, caught: caught.size },
      flags: per
        .map(({ f, ms }) => ({ ...f, ...stats(ms) }))
        .sort((a, b) => (a.kind === 'wallet' ? 1 : 0) - (b.kind === 'wallet' ? 1 : 0) || b.launches - a.launches || b.id - a.id),
    };
  });

  app.get<{ Params: { id: string } }>('/flags/:id/matches', async (req, reply) => {
    if (!deps.db) return reply.code(503).send({ error: 'database not configured' });
    const id = Number(req.params.id);
    const [f] = await deps.db.select().from(schema.redFlags).where(sql`${schema.redFlags.id} = ${id}`);
    if (!f) return reply.code(404).send({ error: 'no such flag' });
    const ls = (await launches(deps.db, 30)).filter((l) => catches(f, l)).sort((a, b) => +new Date(b.detected) - +new Date(a.detected));
    return { flag: f, ...stats(ls), matches: ls.slice(0, 200).map((l) => ({ ...l, trapped: Number(l.trapped) > 0, bad: bad(l) })) };
  });

  app.post('/flags', async (req, reply) => {
    const db = await guard(req, reply);
    if (!db) return;
    const body = AddBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'bad request' });
    const by = who(req);
    const want: { kind: Flag['kind']; value: string }[] = [];
    if ('fromToken' in body.data) {
      // flag a token's whole pattern: the token, its code, its launcher and the wallets behind it
      const t = body.data.fromToken;
      const [rows] = (await db.execute(sql`
        select lower(l.deployer) creator, lower(l.funder) funder, lower(l.lp_adder) adder, lower(l.launcher) launcher, c.code_hash code, c.token_symbol symbol
        from launches l left join launch_checks c on c.launch_id = l.id where lower(l.token) = ${t}`)) as unknown as [Partial<L>[]];
      want.push({ kind: 'token', value: t });
      for (const r of rows) {
        if (r.code) want.push({ kind: 'code', value: r.code });
        if (r.launcher) want.push({ kind: 'launcher', value: r.launcher });
        if (r.symbol && normName(r.symbol)) want.push({ kind: 'name', value: normName(r.symbol) });
        for (const w of [r.creator, r.adder, r.funder]) if (w) want.push({ kind: 'wallet', value: w });
      }
    } else {
      if (!VALUE[body.data.kind]!.test(body.data.value)) return reply.code(400).send({ error: `not a valid ${body.data.kind} value` });
      want.push({ kind: body.data.kind, value: body.data.value });
    }
    const added: typeof want = [];
    for (const w of [...new Map(want.map((w) => [`${w.kind}:${w.value}`, w])).values()]) {
      const [r] = await db.insert(schema.redFlags).ignore().values({ ...w, reason: body.data.reason, source: 'manual', createdBy: by, createdAt: new Date() });
      if ((r as unknown as { affectedRows: number }).affectedRows === 1) added.push(w);
    }
    void audit(db, 'flags.add', null, { added, reason: body.data.reason }, by);
    return { added, existing: want.length - added.length, note: 'fromToken' in body.data && want.length === 1 ? 'token not in recorded launches: flagged the token only' : undefined };
  });

  app.patch<{ Params: { id: string } }>('/flags/:id', async (req, reply) => {
    const db = await guard(req, reply);
    if (!db) return;
    const body = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'want {enabled: boolean}' });
    const id = Number(req.params.id);
    const [r] = await db.update(schema.redFlags).set({ enabled: body.data.enabled }).where(sql`${schema.redFlags.id} = ${id}`);
    if (!(r as unknown as { affectedRows: number }).affectedRows) return reply.code(404).send({ error: 'no such flag' });
    void audit(db, 'flags.enabled', { id }, { id, enabled: body.data.enabled }, who(req));
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/flags/:id', async (req, reply) => {
    const db = await guard(req, reply);
    if (!db) return;
    const id = Number(req.params.id);
    const [f] = await db.select().from(schema.redFlags).where(sql`${schema.redFlags.id} = ${id}`);
    if (!f) return reply.code(404).send({ error: 'no such flag' });
    await db.delete(schema.redFlags).where(sql`${schema.redFlags.id} = ${id}`);
    void audit(db, 'flags.delete', f, null, who(req));
    return { ok: true };
  });
}
