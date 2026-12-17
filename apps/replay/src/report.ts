/**
 * Phase 8 report: replay every recorded V2/WBNB launch (paths from `collect`) under each entry lane ×
 * exit setting, in optimistic and conservative fill modes, check the replay against what the paper
 * lanes actually booked, and write docs/phase-8-report.md.
 *
 *   pnpm --filter @lh/replay report
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPool } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import { parseLadder, type ExitParams } from '../../engine/src/positions/exits';
import { NEVER } from '../../engine/src/strategy/trader';
import { loadLaunches, loadPath, type LaunchRow } from './data';
import { replay, type PathPoint, type ReplayParams } from './sim';

const E18 = 10n ** 18n;
const SIZE = E18 / 1000n; // 0.001 BNB, the LIVE dust size
const GAS = 150_000n * 50_000_000n; // 150k gas at 0.05 gwei per tx
const BLOCK_MS = 450;
/** Guard outcomes, not filters: a launch blocked only by these passed the filters. */
const GUARD = (r: string) => r === 'already-holding' || r === 'max-open-positions' || r === 'daily-spend-cap' || r.startsWith('paused:') || r.startsWith('live-');

/** Entry sets: what each paper book/lane really entered (at its entry block), and every launch (2 blocks in). */
const LANES = ['safe', 'shadow-lp', 'shadow-open', 'every launch'] as const;
const laneRuns = (lane: (typeof LANES)[number], runs: Run[]) => (lane === 'every launch' ? runs : entered(lane, runs));
const CURRENT: ExitParams = { ladder: parseLadder('2:0.5,4:0.25'), stopLossPct: 35, trailPct: 30, maxHoldMs: 60 * 60_000 };

/** Launches a book/lane really entered at the time, replayed from its own entry block. */
function entered(profile: string, runs: Run[]): Run[] {
  return runs
    .filter((r) => r.l.actual[profile]?.buyBlock != null)
    .map((r) => ({ ...r, delay: r.l.actual[profile]!.buyBlock! }));
}

function takes(lane: { ignore: Set<string> }, l: LaunchRow): boolean {
  if (!l.reasons) return false; // never evaluated
  const rs = l.reasons.filter((r) => !GUARD(r));
  if (rs.some((r) => NEVER.has(r))) return false;
  return rs.every((r) => lane.ignore.has(r));
}

type Run = { l: LaunchRow; path: PathPoint[]; delay?: number };
type Stats = { n: number; wins: number; total: number; exTop2: number; median: number; avgPct: number; worst: number; emergencies: number; trapped: number };
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 0; };

function stats(pnls: { pnl: number; exit: string; trapped: boolean }[]): Stats {
  const xs = pnls.map((p) => p.pnl).sort((a, b) => a - b);
  const n = xs.length;
  const total = xs.reduce((s, x) => s + x, 0);
  const size = Number(SIZE) / 1e18;
  return {
    n,
    wins: xs.filter((x) => x > 0).length,
    total,
    exTop2: xs.slice(0, Math.max(0, n - 2)).reduce((s, x) => s + x, 0),
    median: n ? xs[Math.floor(n / 2)]! / size : 0,
    avgPct: n ? (total / n / size) * 100 : 0,
    worst: n ? xs[0]! : 0,
    emergencies: pnls.filter((p) => p.exit.startsWith('emergency')).length,
    trapped: pnls.filter((p) => p.trapped).length,
  };
}

function run(runs: Run[], params: Omit<ReplayParams, 'sellFails' | 'buyTaxBps' | 'sellTaxBps'>, minLiqBnb = 0) {
  const out: { pnl: number; exit: string; trapped: boolean; l: LaunchRow }[] = [];
  for (const { l, path, delay } of runs) {
    const r = replay(path, { ...params, entryDelayBlocks: delay ?? params.entryDelayBlocks, sellFails: l.sellFails, buyTaxBps: l.buyTaxBps, sellTaxBps: l.sellTaxBps });
    if (!r.entered) continue;
    if (Number(r.entryQuoteWei) / 1e18 < minLiqBnb) continue;
    out.push({ pnl: Number(r.pnlWei) / 1e18, exit: r.exit, trapped: l.sellFails, l });
  }
  return out;
}

const base = (exits: ExitParams, emergencyFill: ReplayParams['emergencyFill'], entryDelayBlocks = 2) => ({
  sizeWei: SIZE,
  entryDelayBlocks,
  exits,
  blockDropPct: 30,
  fromEntryPct: 50,
  blockMs: BLOCK_MS,
  gasPerTxWei: GAS,
  emergencyFill,
});

const f = (x: number, d = 5) => (x >= 0 ? '+' : '') + x.toFixed(d);
const pct = (x: number) => `${Math.round(x)}%`;

const db = createPool(loadDbConfig());
try {
  const launches = await loadLaunches(db);
  const runs: Run[] = [];
  let noPath = 0;
  for (const l of launches) {
    const p = loadPath(l.pool);
    if (!p) {
      noPath++;
      continue;
    }
    runs.push({ l, path: p.path });
  }
  const evaluated = runs.filter((r) => r.l.reasons);
  const first = new Date(Math.min(...runs.map((r) => r.l.detectedAt))).toISOString().slice(0, 16);
  const last = new Date(Math.max(...runs.map((r) => r.l.detectedAt))).toISOString().slice(0, 16);
  const md: string[] = [];
  const say = (s = '') => (md.push(s), console.log(s));

  say('# Phase 8 report: replay of recorded launches');
  say();
  say(`Generated ${new Date().toISOString().slice(0, 16)} UTC by \`pnpm --filter @lh/replay report\`.`);
  say(`Data: ${runs.length} V2/WBNB launches with a reserve path (${first} → ${last} UTC), ${evaluated.length} with a verdict; ${noPath} without a path yet.`);
  say(`Size ${Number(SIZE) / 1e18} BNB per trade, gas ${(Number(GAS) / 1e18).toFixed(7)} BNB per tx, entry 2 blocks (~0.9 s) after the launch block, exits filled on the next block (as the paper manager).`);
  say();
  say('**Fill modes.** *Optimistic* = the paper manager: an emergency exit sells into whatever is left. *Conservative* = an emergency exit into a pool with < 10% of its entry BNB gets nothing (the rugger or faster bots took it, or the sell no longer works). Real results sit between the two, closer to conservative.');
  say();
  say('**Known limits.** Entry-time reasons come from saved verdicts; some were overwritten by engine restarts before the 2026-12-05 fix (they then read as later reasons). Taxes come from the paper positions where one existed, else 0. A token is treated as unsellable if a paper lane got TRAPPED on it or our entry sim / scam-template check failed it (sell returns nothing). Our buy does not move the replayed pool (dust size).');
  say();

  // ---- 1. calibration against what the paper lanes booked
  say('## 1. Calibration: replay vs the paper lanes');
  say();
  say('Same launches, current exits, optimistic fills (the paper manager\'s model). Close agreement means the replay can be trusted for the grid below.');
  say();
  say('| Lane | Launches | Paper avg | Replay avg | Paper median | Replay median | Same sign |');
  say('|---|---|---|---|---|---|---|');
  for (const lane of ['shadow-lp', 'shadow-open', 'safe']) {
    const both = runs.filter((r) => r.l.actual[lane] && r.l.actual[lane]!.status !== 'open');
    let same = 0;
    let a = 0;
    let b = 0;
    let n = 0;
    const am: number[] = [];
    const bm: number[] = [];
    for (const r of both) {
      const act = r.l.actual[lane]!;
      const rep = replay(r.path, { ...base(CURRENT, 'optimistic', act.buyBlock ?? 2), sellFails: r.l.sellFails, buyTaxBps: r.l.buyTaxBps, sellTaxBps: r.l.sellTaxBps });
      if (!rep.entered || act.costWei === 0n) continue;
      const ap = Number(act.pnlWei) / Number(act.costWei);
      const rp = Number(rep.pnlWei) / Number(rep.costWei);
      a += ap;
      b += rp;
      am.push(ap);
      bm.push(rp);
      n++;
      if (Math.sign(ap) === Math.sign(rp)) same++;
    }
    say(`| ${lane} | ${n} | ${n ? pct((a / n) * 100) : '–'} | ${n ? pct((b / n) * 100) : '–'} | ${pct(median(am) * 100)} | ${pct(median(bm) * 100)} | ${n ? pct((same / n) * 100) : '–'} |`);
  }
  say();

  // ---- 2. current setup per lane
  say('## 2. Current exits, per lane');
  say();
  say('| Lane | Fill | Trades | Win % | Total BNB | Total w/o best 2 | Avg % | Median x | Emergency exits | Unsellable |');
  say('|---|---|---|---|---|---|---|---|---|---|');
  for (const lane of LANES) {
    const rs = laneRuns(lane, runs);
    for (const mode of ['optimistic', 'conservative'] as const) {
      const s = stats(run(rs, base(CURRENT, mode)));
      say(`| ${lane} | ${mode} | ${s.n} | ${s.n ? pct((s.wins / s.n) * 100) : '–'} | ${f(s.total)} | ${f(s.exTop2)} | ${pct(s.avgPct)} | ${s.median.toFixed(2)} | ${s.emergencies} | ${s.trapped} |`);
    }
  }
  say();

  // ---- 3. entry speed
  say('## 3. Entry speed (every launch, current exits, conservative)');
  say();
  say('| Entry delay | Trades | Win % | Total BNB | Total w/o best 2 |');
  say('|---|---|---|---|---|');
  const open = runs;
  for (const d of [1, 2, 5, 10, 20, 40, 130]) {
    const s = stats(run(open, base(CURRENT, 'conservative', d)));
    say(`| ${d} blocks (~${((d * BLOCK_MS) / 1000).toFixed(1)} s) | ${s.n} | ${s.n ? pct((s.wins / s.n) * 100) : '–'} | ${f(s.total)} | ${f(s.exTop2)} |`);
  }
  say();

  // ---- 4. exit grid
  const ladders = ['2:0.5,4:0.25', '1.5:0.5,3:0.25', '1.3:0.5,2:0.25', '2:0.5,10:0.25', '3:0.75'];
  const grid: { lane: string; minLiq: number; ex: string; exits: ExitParams; con: Stats; opt: Stats }[] = [];
  for (const lane of LANES) {
    const rs = laneRuns(lane, runs);
    if (rs.length < 10) continue;
    for (const minLiq of [0, 10]) {
      for (const ld of ladders)
        for (const sl of [25, 35, 50, 70])
          for (const tr of [20, 30, 50])
            for (const hold of [10, 30, 60]) {
              const exits: ExitParams = { ladder: parseLadder(ld), stopLossPct: sl, trailPct: tr, maxHoldMs: hold * 60_000 };
              grid.push({
                lane,
                minLiq,
                ex: `TP ${ld} · SL ${sl}% · trail ${tr}% · hold ${hold}m`,
                exits,
                con: stats(run(rs, base(exits, 'conservative'), minLiq)),
                opt: stats(run(rs, base(exits, 'optimistic'), minLiq)),
              });
            }
    }
  }
  say(`## 4. Exit grid: best settings by conservative total without the best 2 trades`);
  say();
  say(`${grid.length} combinations (entry sets × liquidity ≥ 0 or 10 BNB × ${ladders.length} ladders × 4 stop-losses × 3 trails × 3 hold times). Ranking leaves out each setting's 2 best trades, so one lucky token can't win it.`);
  say();
  say('| # | Entries | Min liq | Exits | Trades | Win % | Median x | Conservative | w/o best 2 | Optimistic |');
  say('|---|---|---|---|---|---|---|---|---|---|');
  const ranked = grid.filter((g) => g.con.n >= 10).sort((a, b) => b.con.exTop2 - a.con.exTop2);
  ranked.slice(0, 15).forEach((g, i) =>
    say(`| ${i + 1} | ${g.lane} | ${g.minLiq || '–'} | ${g.ex} | ${g.con.n} | ${pct((g.con.wins / g.con.n) * 100)} | ${g.con.median.toFixed(2)} | ${f(g.con.total)} | ${f(g.con.exTop2)} | ${f(g.opt.total)} |`),
  );
  say();
  say('Best setting per entry set:');
  say();
  for (const lane of LANES) {
    const g = ranked.find((g) => g.lane === lane);
    if (g) say(`- ${lane}: rank ${ranked.indexOf(g) + 1} · ${g.minLiq ? `min liq ${g.minLiq} · ` : ''}${g.ex} · ${g.con.n} trades · win ${pct((g.con.wins / g.con.n) * 100)} · conservative ${f(g.con.total)} (w/o best 2 ${f(g.con.exTop2)}) · optimistic ${f(g.opt.total)}`);
  }
  say();
  say('Current exits (TP 2:0.5,4:0.25 · SL 35% · trail 30% · hold 60m) for comparison:');
  say();
  for (const g of grid.filter((g) => g.minLiq === 0 && g.ex === 'TP 2:0.5,4:0.25 · SL 35% · trail 30% · hold 60m'))
    say(`- ${g.lane}: rank ${ranked.indexOf(g) + 1} of ${ranked.length} · ${g.con.n} trades · conservative ${f(g.con.total)} (w/o best 2 ${f(g.con.exTop2)}) · optimistic ${f(g.opt.total)}`);
  say();
  const positive = ranked.filter((g) => g.con.exTop2 > 0).length;
  say(`Settings with a positive conservative total without the best 2: **${positive} of ${ranked.length}** (with ≥ 10 trades).`);
  say();
  writeFileSync(join(import.meta.dirname, '../../../docs/phase-8-report.md'), md.join('\n') + '\n');
  console.log('\nwritten docs/phase-8-report.md');
} finally {
  await db.end();
}
