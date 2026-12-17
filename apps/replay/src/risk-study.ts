/**
 * Phase 4 risk study: which entry-time signals separate rugs and traps from winners?
 *
 * For every launch shadow-lp-fast entered (LIVE's entry set, same entries as shadow-lp), rebuild the
 * holder features at the entry block from the token's Transfer logs and scan its bytecode (the sim
 * features need state from the entry block, which public RPC no longer has: those come from live rows).
 * Saved to risk_features (source = backfill; never overwrites a live row) and cached in data/replay.
 * Then every mark and threshold is scored: how many entries it would refuse, and the rug rate, trap
 * rate and ROI of the refused vs the kept. Writes docs/risk-study.md.
 *
 *   pnpm --filter @lh/replay risk            (incremental: cached launches are not fetched again)
 */
import { createDb, createPool, schema, sql } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { bsc } from 'viem/chains';
import { riskScore, type RiskFeatures } from '../../engine/src/risk/features';
import { fetchTransfers, holderFeatures, type HolderFeatures } from '../../engine/src/risk/holders';
import { scanBytecode, type StaticScan } from '../../engine/src/risk/static';
import { riskRow } from '../../engine/src/sinks/db';

const LANE = process.env.RISK_LANE ?? 'shadow-lp-fast';
const CACHE = join(import.meta.dirname, '../../../data/replay/risk-features.json');
const OUT = join(import.meta.dirname, '../../../docs/risk-study.md');
const RPC = process.env.ORIGIN_RPC_URL || 'https://bsc-rpc.publicnode.com';

type Row = {
  id: string; token: string; pool: string; block: number; entryBlock: number; status: string; pnl: number; cost: number;
  holdS: number; reason: string; creator: string | null; launcher: string | null; funder: string | null; lpAdder: string | null;
};
type Cached = { holders: HolderFeatures | null; scan: StaticScan | null; err?: string };

const pool = createPool(loadDbConfig());
const db = createDb(pool);
const client = createPublicClient({ chain: bsc, transport: http(RPC, { retryCount: 2, timeout: 30_000 }) });

const [rows] = (await pool.query(
  `select l.id, l.token, l.pool, l.block, l.deployer, l.launcher, l.funder, l.lp_adder, p.status, p.exit_reason,
          cast(p.cost_quote as double) cost, cast(coalesce(p.proceeds_quote,0) - p.cost_quote - coalesce(p.gas_quote,0) as double) pnl,
          timestampdiff(microsecond, l.detected_at, p.opened_at) / 1000 entry_ms,
          timestampdiff(second, p.opened_at, coalesce(p.closed_at, p.opened_at)) hold_s
     from positions p join launches l on l.id = p.launch_id
    where p.profile = ? and p.status in ('closed','trapped') and l.block is not null order by p.opened_at`,
  [LANE],
)) as unknown as [Record<string, string | number | null>[]];
const launches: Row[] = rows.map((r) => ({
  id: String(r.id), token: String(r.token).toLowerCase(), pool: String(r.pool).toLowerCase(), block: Number(r.block),
  entryBlock: Number(r.block) + 1 + Math.max(0, Math.round(Number(r.entry_ms ?? 0) / 450)),
  status: String(r.status), pnl: Number(r.pnl), cost: Number(r.cost), holdS: Number(r.hold_s ?? 0), reason: String(r.exit_reason ?? ''),
  creator: (r.deployer as string) ?? null, launcher: (r.launcher as string) ?? null, funder: (r.funder as string) ?? null, lpAdder: (r.lp_adder as string) ?? null,
}));
console.log(`${launches.length} ${LANE} trades`);

const cache: Record<string, Cached> = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, 'utf8'), (_k, v) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) : {};
const save = () => {
  mkdirSync(join(CACHE, '..'), { recursive: true });
  writeFileSync(CACHE, JSON.stringify(cache, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)));
};

let done = 0;
const todo = launches.filter((l) => !cache[l.id]);
const work = async (l: Row) => {
  const out: Cached = { holders: null, scan: null };
  try {
    const [logs, code] = await Promise.all([
      fetchTransfers(client, l.token as Address, BigInt(l.block - 9000), BigInt(l.entryBlock)),
      client.getCode({ address: l.token as Address }),
    ]);
    out.holders = holderFeatures(logs, { token: l.token, pool: l.pool, atBlock: l.entryBlock, launcher: l.launcher, insiders: [l.creator, l.lpAdder, l.funder] });
    out.scan = scanBytecode(code as Hex | undefined);
  } catch (e) {
    out.err = (e as Error).message.split('\n')[0]?.slice(0, 120);
  }
  cache[l.id] = out;
  if (!out.err) {
    const { score, marks } = riskScore({ holders: out.holders, scan: out.scan, limits: null });
    const f: RiskFeatures = { launchId: l.id, token: l.token as Address, atBlock: l.entryBlock, holders: out.holders, scan: out.scan, limits: null, origin: null, score, marks, latencyMs: 0, errors: [] };
    await db.insert(schema.riskFeatures).values(riskRow(f, 'backfill')).onDuplicateKeyUpdate({ set: { launchId: sql`launch_id` } }).catch(() => {});
  }
  if (++done % 25 === 0) {
    save();
    console.log(`  ${done}/${todo.length}`);
  }
};
for (let i = 0; i < todo.length; i += 4) await Promise.all(todo.slice(i, i + 4).map(work));
save();

// ---------------------------------------------------------------------------------------- analysis
type S = { l: Row; h: HolderFeatures | null; s: StaticScan | null; marks: string[] };
const set: S[] = launches
  .filter((l) => cache[l.id] && !cache[l.id]!.err)
  .map((l) => {
    const c = cache[l.id]!;
    return { l, h: c.holders, s: c.scan, marks: riskScore({ holders: c.holders, scan: c.scan, limits: null }).marks };
  });
const fastRug = (l: Row) => (l.status === 'trapped' || /emergency|LP removed|drained/i.test(l.reason)) && l.holdS <= 60;
const rugged = (l: Row) => l.status === 'trapped' || /emergency|LP removed|drained/i.test(l.reason);
const stats = (xs: S[]) => {
  const n = xs.length;
  const cost = xs.reduce((t, x) => t + x.l.cost, 0);
  const pnl = xs.reduce((t, x) => t + x.l.pnl, 0);
  const pct = (k: number) => (n ? `${Math.round((100 * k) / n)}%` : '–');
  return {
    n,
    fast: pct(xs.filter((x) => fastRug(x.l)).length),
    rug: pct(xs.filter((x) => rugged(x.l)).length),
    trap: pct(xs.filter((x) => x.l.status === 'trapped').length),
    win: pct(xs.filter((x) => x.l.pnl > 0).length),
    roi: cost ? `${pnl >= 0 ? '+' : ''}${Math.round((100 * pnl) / cost)}%` : '–',
    pnlBnb: pnl / 1e18,
  };
};
const all = stats(set);

type Test = { name: string; hit: (x: S) => boolean | null };
const num = (name: string, get: (x: S) => number | null | undefined, cuts: number[], unit = (v: number) => `${v}`) =>
  cuts.map((c): Test => ({ name: `${name} ≥ ${unit(c)}`, hit: (x) => { const v = get(x); return v === null || v === undefined ? null : v >= c; } }));
const pctU = (v: number) => `${v / 100}%`;
const tests: Test[] = [
  ...Object.keys(Object.fromEntries(set.flatMap((x) => x.marks.map((m) => [m, 1])))).map((m): Test => ({ name: `mark ${m}`, hit: (x) => x.marks.includes(m) })),
  ...num('same-block buyers', (x) => x.h?.sameBlockBuyers, [1, 2, 3, 5]),
  ...num('buyers in LP block +2', (x) => x.h?.first3Buyers, [2, 3, 5, 8]),
  ...num('same-block buy share', (x) => x.h?.sameBlockBuyBps, [100, 500, 1000, 2000], pctU),
  ...num('first-3-block buy share', (x) => x.h?.first3BuyBps, [500, 1000, 2000, 3000], pctU),
  ...num('top-10 share', (x) => x.h?.top10Bps, [1000, 2000, 3000, 5000], pctU),
  ...num('top-1 share', (x) => x.h?.top1Bps, [300, 500, 1000, 2000], pctU),
  ...num('insider share', (x) => x.h?.insiderBps, [1, 100, 500, 1000], pctU),
  ...num('early-holder share', (x) => x.h?.earlyBps, [100, 1000, 2000, 4000], pctU),
  ...num('holders at entry', (x) => x.h?.holders, [5, 20, 50, 150]),
  ...num('sells before entry', (x) => x.h?.sells, [1, 3, 10]),
  ...num('blocks since LP add', (x) => x.h?.ageBlocks, [3, 10, 50, 200]),
  ...num('code size (bytes)', (x) => x.s?.codeSize, [2000, 4000, 8000, 16000]),
  { name: 'holders < 10', hit: (x) => (x.h ? x.h.holders < 10 : null) },
  { name: 'ANY: early-sells, first3>=3, late-entry', hit: (x) => ['early-sells', 'first3>=3', 'late-entry'].some((m) => x.marks.includes(m)) },
  { name: 'ANY: early-sells, first3>=3', hit: (x) => ['early-sells', 'first3>=3'].some((m) => x.marks.includes(m)) },
  { name: 'no owner getter', hit: (x) => (x.s ? !x.s.powers.ownable : null) },
];

const lines: string[] = [];
lines.push(
  `# Phase 4 risk study (${new Date().toISOString().slice(0, 10)})`,
  '',
  `Entry set: **${LANE}** closed/trapped trades (LIVE's entries). ${set.length} of ${launches.length} trades with features ` +
    `(${launches.length - set.length} failed to fetch). Holder features rebuilt from Transfer logs at the entry block; bytecode from today's code. ` +
    `The sim features (transfer tax, large-size buy/sell) need entry-block state and are recorded live from now on.`,
  '',
  `- **fast rug** = trapped or emergency exit within 60 s of entry; **rug** = the same at any time; **trap** = TRAPPED.`,
  `- ROI = lane PnL / cost on that subset. A good rule refuses a subset with a high rug rate **and** a ROI below the kept set.`,
  '',
  `**All trades:** n ${all.n} · fast rug ${all.fast} · rug ${all.rug} · trapped ${all.trap} · win ${all.win} · ROI ${all.roi}`,
  '',
  '| Signal | Refused n | Refused fast rug | Refused rug | Refused trap | Refused win | Refused ROI | Kept n | Kept fast rug | Kept ROI | Kept PnL change |',
  '|---|---|---|---|---|---|---|---|---|---|---|',
);
const ranked: { t: Test; yes: ReturnType<typeof stats>; no: ReturnType<typeof stats> }[] = [];
for (const t of tests) {
  const known = set.filter((x) => t.hit(x) !== null);
  const yes = stats(known.filter((x) => t.hit(x)));
  const no = stats(known.filter((x) => !t.hit(x)));
  if (yes.n < 5 || no.n < 5) continue;
  ranked.push({ t, yes, no });
}
ranked.sort((a, b) => a.yes.pnlBnb - b.yes.pnlBnb);
for (const { t, yes, no } of ranked) {
  lines.push(`| ${t.name} | ${yes.n} | ${yes.fast} | ${yes.rug} | ${yes.trap} | ${yes.win} | ${yes.roi} | ${no.n} | ${no.fast} | ${no.roi} | ${yes.pnlBnb >= 0 ? '−' : '+'}${Math.abs(yes.pnlBnb).toFixed(5)} BNB |`);
}
lines.push('', 'Sorted by what refusing the subset would have saved (most first). "Kept PnL change" = PnL of the refused trades, removed from the lane.', '');
// stability: the candidate rule on each half of the data (by entry time)
const half = Math.floor(set.length / 2);
lines.push('## Stability of the candidate rules (first half / second half by time)', '', '| Rule | Half | Refused n | Refused rug | Refused ROI | Kept ROI | Lane ROI without the rule |', '|---|---|---|---|---|---|---|');
for (const t of tests.filter((x) => x.name.startsWith('ANY'))) {
  for (const [name, part] of [['1st', set.slice(0, half)], ['2nd', set.slice(half)]] as const) {
    const yes = stats(part.filter((x) => t.hit(x)));
    const no = stats(part.filter((x) => !t.hit(x)));
    lines.push(`| ${t.name} | ${name} | ${yes.n} | ${yes.rug} | ${yes.roi} | ${no.roi} | ${stats(part).roi} |`);
  }
}
lines.push('');
mkdirSync(join(OUT, '..'), { recursive: true });
writeFileSync(OUT, lines.join('\n'));
console.log(lines.slice(0, 12).join('\n'));
console.log(`... ${ranked.length} signals → ${OUT}`);
await pool.end();
