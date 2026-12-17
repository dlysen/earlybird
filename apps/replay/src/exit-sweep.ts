/**
 * Exit sweep (docs/exit-sweep.md): which take-profit / hold time beats the ruggers' game?
 *
 * Replays every launch a shadow lane or the LIVE book really entered (its own entry block) under a grid
 * of exits, with a TRAP model: from the moment a token turned unsellable, every sell gets nothing.
 *   trap time = first failed sell probe (sell_probes, exact) when recorded, else the last successful
 *   sell before a TRAPPED close (pessimistic), else none.
 * Also re-analyses the LIVE book as if it had closed after 5 / 8 / 10 min instead of what it did.
 *
 *   pnpm --filter @lh/replay exec tsx --env-file-if-exists=../../.env src/exit-sweep.ts [--since 2026-12-06T04:00]
 *   (run collect first: replays need each launch's reserve path)
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPool } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import type { ExitParams, Rung } from '../../engine/src/positions/exits';
import { loadLaunches, loadPath, type LaunchRow } from './data';
import { replay, type PathPoint } from './sim';

const BLOCK_MS = 450;
const SIZE = 10n ** 15n; // 0.001 BNB, the LIVE size
const GAS = 150_000n * 50_000_000n;
const LANES = ['shadow-lp', 'shadow-lp-fast', 'shadow-open', 'shadow-flagged', 'open-lp'];
const since = (() => {
  const i = process.argv.indexOf('--since');
  return i > 0 ? Date.parse(`${process.argv[i + 1]}Z`) : 0;
})();

type Run = { l: LaunchRow; path: PathPoint[]; delay: number; trapBlock: number | null; live: boolean };

/** From block `at` on, the pool is dust: every sell returns ~nothing (the token stopped selling). */
const cut = (path: PathPoint[], at: number): PathPoint[] => {
  const out = path.filter((p) => p.b < at);
  const last = out[out.length - 1] ?? path[0]!;
  out.push({ b: at, rt: last.rt * 1000n, rq: 1n });
  return out;
};

const db = createPool(loadDbConfig());
let probeTraps: { id: string; ms: string }[] = [];
let tradeTraps: { id: string; ok_ms: string | null }[] = [];
let liveRows: { id: string; launch_id: string; symbol: string | null; status: string; pnl: string; held_s: number; exit_reason: string | null }[] = [];
let launches: LaunchRow[] = [];
try {
  launches = await loadLaunches(db);
  [probeTraps] = (await db.query(
    `select s.launch_id id, min(timestampdiff(microsecond, l.detected_at, s.created_at)) / 1000 ms
       from sell_probes s join launches l on l.id = s.launch_id
      where s.kind = 'sell-sim' and not s.ok and s.stage in ('sell', 'approve') group by s.launch_id`,
  ).catch(() => [[]])) as unknown as [typeof probeTraps];
  [tradeTraps] = (await db.query(
    `select p.launch_id id, max((select max(timestampdiff(microsecond, l.detected_at, t.created_at)) / 1000 from trades t
            where t.position_id = p.id and t.side = 'sell' and t.quote_amt > 0)) ok_ms
       from positions p join launches l on l.id = p.launch_id where p.status = 'trapped' group by p.launch_id`,
  )) as unknown as [typeof tradeTraps];
  [liveRows] = (await db.query(
    `select id, launch_id, symbol, status, (coalesce(proceeds_quote,0) - cost_quote - coalesce(gas_quote,0)) / 1e18 pnl,
            timestampdiff(second, opened_at, closed_at) held_s, exit_reason
       from positions where mode = 'LIVE' and launch_id is not null order by opened_at`,
  )) as unknown as [typeof liveRows];
} finally {
  await db.end();
}

const toBlock = (ms: number) => 1 + Math.max(0, Math.round(ms / BLOCK_MS));
const traps = new Map<string, number>();
for (const t of tradeTraps) traps.set(t.id, t.ok_ms === null ? 0 : toBlock(Number(t.ok_ms)) + 1);
for (const t of probeTraps) traps.set(t.id, toBlock(Number(t.ms))); // exact beats the trade-based guess

const runs: Run[] = [];
let noPath = 0;
for (const l of launches) {
  if (l.detectedAt < since) continue;
  const a = LANES.map((k) => l.actual[k]).find((x) => x && x.buyBlock !== null);
  if (!a) continue;
  const p = loadPath(l.pool);
  if (!p) {
    noPath++;
    continue;
  }
  runs.push({ l, path: p.path, delay: a.buyBlock!, trapBlock: traps.get(l.id) ?? null, live: !!l.actual['open-lp'] && liveRows.some((r) => r.launch_id === l.id) });
}

const L = (...r: [number, number][]): Rung[] => r.map(([multiple, fraction]) => ({ multiple, fraction }));
const ex = (ladder: Rung[], holdMin: number): ExitParams => ({ ladder, stopLossPct: 25, trailPct: 30, maxHoldMs: holdMin * 60_000 });

function evaluate(set: Run[], e: ExitParams) {
  const xs: number[] = [];
  const exits: Record<string, number> = {};
  for (const r of set) {
    const path = r.trapBlock !== null ? cut(r.path, Math.max(r.delay + 1, r.trapBlock)) : r.path;
    const res = replay(path, {
      sizeWei: SIZE, entryDelayBlocks: r.delay, buyTaxBps: r.l.buyTaxBps, sellTaxBps: r.l.sellTaxBps, exits: e,
      blockDropPct: 30, fromEntryPct: 50, blockMs: BLOCK_MS, gasPerTxWei: GAS, emergencyFill: 'conservative', sellFails: false,
    });
    if (!res.entered) continue;
    xs.push(Number(res.pnlWei) / 1e18);
    const k = res.exit.split(':')[0]!;
    exits[k] = (exits[k] ?? 0) + 1;
  }
  xs.sort((a, b) => a - b);
  const n = xs.length;
  const size = Number(SIZE) / 1e18;
  const sum = xs.reduce((s, x) => s + x, 0);
  const ex3 = xs.slice(0, Math.max(0, n - 3)).reduce((s, x) => s + x, 0);
  return { n, pnl: sum, roi: n ? (100 * sum) / n / size : 0, roiEx3: n > 3 ? (100 * ex3) / (n - 3) / size : 0, win: n ? (100 * xs.filter((x) => x > 0).length) / n : 0, exits };
}

const md: string[] = [];
const say = (s = '') => (md.push(s), console.log(s));
const pc = (x: number) => `${x >= 0 ? '+' : ''}${Math.round(x)}%`;
const exitMix = (e: Record<string, number>) => `${e['take-profit'] ?? 0} / ${e['time'] ?? 0} / ${e['emergency'] ?? 0}`;

say('# Exit sweep: take profit before the ruggers');
say();
say(`Generated ${new Date().toISOString().slice(0, 16)} UTC by \`apps/replay/src/exit-sweep.ts\`${since ? ` (launches since ${new Date(since).toISOString().slice(0, 16)})` : ''}.`);
say(`${runs.length} entered launches replayed (${noPath} without a reserve path: run collect), ${runs.filter((r) => r.trapBlock !== null).length} with a trap time (${probeTraps.length} exact from sell probes). 0.001 BNB per trade, conservative emergency fills, SL 25%.`);
say();

// 1. hold-time sweep
say('## 1. Hold time (sell 100% at 3x vs 75% at 3x)');
say();
say('| Max hold | 3x 100%: ROI | ex-top3 | win | tp / time / rug | 3x 75%: ROI | ex-top3 |');
say('|---|---|---|---|---|---|---|');
for (const m of [1, 2, 3, 4, 5, 6, 8, 10, 15]) {
  const a = evaluate(runs, ex(L([3, 1]), m));
  const b = evaluate(runs, ex(L([3, 0.75]), m));
  say(`| ${m} min | ${pc(a.roi)} | ${pc(a.roiEx3)} | ${Math.round(a.win)}% | ${exitMix(a.exits)} | ${pc(b.roi)} | ${pc(b.roiEx3)} |`);
}
say();

// 2. take-profit level
say('## 2. Take-profit level (sell 100%, 10 min)');
say();
say('| TP | ROI | ex-top3 | win |');
say('|---|---|---|---|');
for (const m of [1.1, 1.2, 1.3, 1.5, 2, 2.5, 3, 4, 5]) {
  const a = evaluate(runs, ex(L([m, 1]), 10));
  say(`| ${m}x | ${pc(a.roi)} | ${pc(a.roiEx3)} | ${Math.round(a.win)}% |`);
}
say();

// 3. when do traps and rugs hit
const bucket = (xs: number[]) => {
  const edges = [60, 120, 180, 300, 480, 600];
  return [...edges.map((e, i) => xs.filter((x) => x > (i ? edges[i - 1]! : -1) && x <= e).length), xs.filter((x) => x > 600).length];
};
const trapS = runs.filter((r) => r.trapBlock !== null).map((r) => ((r.trapBlock! - r.delay) * BLOCK_MS) / 1000);
const rugS: number[] = [];
for (const r of runs) {
  const e = [...r.path].reverse().find((p) => p.b <= r.delay) ?? r.path[0]!;
  const rug = r.path.find((p) => p.b > r.delay && p.rq * 2n < e.rq);
  if (rug) rugS.push(((rug.b - r.delay) * BLOCK_MS) / 1000);
}
say('## 3. When traps and rugs hit (seconds after entry)');
say();
say('| | 0–60 | 60–120 | 120–180 | 180–300 | 300–480 | 480–600 | > 600 |');
say('|---|---|---|---|---|---|---|---|');
say(`| trap (sell stops working) | ${bucket(trapS).join(' | ')} |`);
say(`| rug (pool BNB < 50% of entry) | ${bucket(rugS).join(' | ')} |`);
say();

// 4. the LIVE book: what it did vs closing after 5 / 8 / 10 min
const live = runs.filter((r) => r.live);
say('## 4. LIVE book: actual vs the same entries closed after 5 / 8 / 10 min');
say();
const actual = liveRows.filter((r) => live.some((x) => x.l.id === r.launch_id));
const actualPnl = actual.reduce((s, r) => s + Number(r.pnl), 0);
say(`${liveRows.length} LIVE positions, ${live.length} with a reserve path. Actual PnL of those: ${actualPnl >= 0 ? '+' : ''}${actualPnl.toFixed(5)} BNB.`);
say();
say('| Exit | n | PnL BNB | ROI | win | tp / time / rug |');
say('|---|---|---|---|---|---|');
for (const [name, e] of [
  ['3x 100%, 5 min', ex(L([3, 1]), 5)],
  ['3x 100%, 8 min', ex(L([3, 1]), 8)],
  ['3x 100%, 10 min', ex(L([3, 1]), 10)],
  ['3x 75% + trail, 10 min', ex(L([3, 0.75]), 10)],
] as const) {
  const a = evaluate(live, e);
  say(`| ${name} | ${a.n} | ${a.pnl >= 0 ? '+' : ''}${a.pnl.toFixed(5)} | ${pc(a.roi)} | ${Math.round(a.win)}% | ${exitMix(a.exits)} |`);
}
say();
say('Replays use the recorded pool reserves and the trap model above; real LIVE fills also pay builder latency and slippage.');

writeFileSync(join(import.meta.dirname, '../../../docs/exit-sweep.md'), `${md.join('\n')}\n`);
console.log('\nwrote docs/exit-sweep.md');
