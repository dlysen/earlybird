/**
 * Scout standard v1 (docs/scout.md): the gates a 48 h+ token must keep passing. Pure functions over
 * one check's inputs, so they are unit-tested and the thresholds are config (SCOUT_* in .env).
 *
 * Each gate returns pass / fail / pending (null: data missing, e.g. holders still being indexed).
 * Status: rugged = removed for good; any fail = failed (removed after SCOUT_REMOVE_AFTER in a row);
 * too young or anything pending = watching; all pass = passing ("green").
 */
import type { LpStatus, MintStatus } from '../risk/launchChecks';
import type { OwnershipStatus } from '../risk/ownership';
import type { StaticScan } from '../risk/static';

export const GATE_IDS = ['age', 'pool', 'lp', 'contract', 'sellable', 'holders', 'trading', 'history', 'face'] as const;
export type GateId = (typeof GATE_IDS)[number];
export const GATE_LABEL: Record<GateId, string> = {
  age: 'Age',
  pool: 'Pool alive',
  lp: 'LP safe',
  contract: 'Contract',
  sellable: 'Sellable',
  holders: 'Holders',
  trading: 'Still trading',
  history: 'Clean history',
  face: 'Public face',
};

export type Gate = { id: GateId; pass: boolean | null; value: string; reason?: string };
export type ScoutStatus = 'watching' | 'passing' | 'failed' | 'removed';

export type ScoutThresholds = {
  minAgeH: number;
  maxAgeD: number;
  minLiqUsd: number;
  minLiqOfPeak: number;
  minLpSafeBps: number;
  minLockDays: number;
  maxTaxBps: number;
  minHolders: number;
  maxTop10Bps: number;
  maxInsiderBps: number;
  minVol24Usd: number;
  minTxns24: number;
  minBuyShare: number;
  maxDrawdown: number;
  removeAfter: number;
};

/** Where the holder data came from: GeckoTerminal, GoPlus (top holders), both, or our Transfer-log index. */
export type HolderSource = 'gecko' | 'goplus' | 'gecko+goplus' | 'logs';
const SOURCE_TAG: Record<HolderSource, string> = { gecko: ' · GT', goplus: ' · GoPlus', 'gecko+goplus': ' · GT+GoPlus', logs: '' };

export type ScoutInputs = {
  now: number;
  pairCreatedAt: number | null;
  /** The pair is a PancakeSwap V2 pair against WBNB (the only route the executor buys). */
  v2Wbnb: boolean | null;
  lp: { status: LpStatus; burnedBps: number | null; lockedBps: number | null; unlockAt: number | null } | null;
  liqUsd: number | null;
  /** Highest liquidity seen while scouting (USD). */
  liqPeakUsd: number | null;
  upgradeable: boolean | null;
  mint: MintStatus | null;
  owner: OwnershipStatus | null;
  scan: StaticScan | null;
  /** Round-trip sim at the small size. */
  sim: { ok: true; buyTaxBps: number; sellTaxBps: number } | { ok: false; stage: string; error: string } | null;
  /**
   * Our executor's exact guarded buy (test-sell in the same tx), simulated from the hot wallet. undefined /
   * null = LIVE not configured or not run (the router sim decides alone).
   */
  exec?: { ok: true; gasUsed: number } | { ok: false; error: string } | null;
  /** Transfer + large-size probe. */
  limits: { transferOk: boolean | null; transferTaxBps: number | null; bigSellOk: boolean | null; bigSellTaxBps: number | null } | null;
  /** `source`: 'gecko' = GeckoTerminal's count (top-10 minus pool and burn), 'logs' = our Transfer-log index. */
  /** `top10Bps` null = the count is known but not the top-10 share yet (GT has no breakdown): the gate stays pending. */
  holders: { holders: number; top10Bps: number | null; insiderBps: number; source?: HolderSource } | null;
  vol24Usd: number | null;
  buys24: number | null;
  sells24: number | null;
  priceUsd: number | null;
  priceMaxUsd: number | null;
  redFlags: string[] | null;
  knownScam: boolean | null;
  links: { websites: string[]; x: string[]; telegram: string[] } | null;
  /** First website answered 2xx/3xx over https (null = not checked yet / no website). */
  websiteUp: boolean | null;
  /** The owner found the face by hand (dashboard "Face found"). */
  faceManual?: ManualFace | null;
};

export type ManualFace = { url: string; kind: 'web' | 'x' | 'telegram'; note: string | null; by: string; at: number };

const usd = (n: number | null) => (n === null ? '?' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`);
const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const g = (id: GateId, pass: boolean | null, value: string, reason?: string): Gate => (reason && pass === false ? { id, pass, value, reason } : { id, pass, value });

export function ageGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  if (i.pairCreatedAt === null) return g('age', null, 'unknown');
  const h = (i.now - i.pairCreatedAt) / 3_600_000;
  const value = h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} d`;
  if (h > t.maxAgeD * 24) return g('age', false, value, `older than ${t.maxAgeD} d`);
  // younger than the minimum: pending (watching), not a fail
  return g('age', h >= t.minAgeH ? true : null, value);
}

export function poolGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  if (i.lp && (i.lp.status === 'removed' || i.lp.status === 'drained')) return g('pool', false, i.lp.status, `LP ${i.lp.status}`);
  if (i.v2Wbnb === false) return g('pool', false, 'not V2/WBNB', 'no PancakeSwap V2 WBNB pair (the only route we buy)');
  if (i.liqUsd === null || i.v2Wbnb === null) return g('pool', null, usd(i.liqUsd));
  if (i.liqUsd < t.minLiqUsd) return g('pool', false, usd(i.liqUsd), `liquidity below ${usd(t.minLiqUsd)}`);
  if (i.liqPeakUsd && i.liqUsd < i.liqPeakUsd * t.minLiqOfPeak)
    return g('pool', false, usd(i.liqUsd), `liquidity ${Math.round((i.liqUsd / i.liqPeakUsd) * 100)}% of its peak ${usd(i.liqPeakUsd)}`);
  return g('pool', true, usd(i.liqUsd));
}

export function lpGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  const lp = i.lp;
  if (!lp || lp.status === 'unknown' || lp.burnedBps === null) return g('lp', null, lp?.status ?? '?');
  const lockedOk = lp.lockedBps && lp.unlockAt !== null && lp.unlockAt >= i.now + t.minLockDays * 86_400_000 ? lp.lockedBps : 0;
  const safe = lp.burnedBps + lockedOk;
  const value = `${pct(safe)} burned/locked`;
  if (safe < t.minLpSafeBps) {
    const shortLock = (lp.lockedBps ?? 0) > 0 && !lockedOk ? ` (lock ends before ${t.minLockDays} d)` : '';
    return g('lp', false, value, `under ${pct(t.minLpSafeBps)} burned or locked${shortLock}`);
  }
  return g('lp', true, value);
}

export function contractGate(i: ScoutInputs): Gate {
  if (i.upgradeable === true) return g('contract', false, 'proxy', 'upgradeable (owner can swap the code)');
  if (i.mint === 'yes') return g('contract', false, 'mintable', 'owner can mint');
  if (i.upgradeable === null || i.mint === null || i.mint === 'unknown' || i.owner === null) return g('contract', null, '?');
  const renounced = i.owner === 'renounced' || i.owner === 'none';
  if (renounced) return g('contract', true, i.owner === 'none' ? 'no owner' : 'renounced');
  const p = i.scan?.powers ?? null;
  if (!p) return g('contract', null, 'owned');
  const powers = (['blacklist', 'freeze', 'pause', 'fee', 'mint'] as const).filter((k) => (p[k] ?? 0) > 0);
  if (i.mint === 'function') powers.push('mint');
  if (powers.length) return g('contract', false, 'owned', `owner keeps ${[...new Set(powers)].join(', ')} powers`);
  return g('contract', true, 'owned, no powers');
}

export function sellableGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  const s = i.sim;
  if (!s) return g('sellable', null, '?');
  if (!s.ok) return s.stage === 'rpc' || s.stage === 'quote' ? g('sellable', null, s.stage) : g('sellable', false, `${s.stage} failed`, s.error.slice(0, 100));
  const x = i.exec;
  const value = `tax ${pct(s.buyTaxBps)}/${pct(s.sellTaxBps)}${x?.ok ? ` · gas ${Math.round(x.gasUsed / 1000)}k` : ''}`;
  // our own executor's guarded buy (with its same-tx test-sell), simulated: what a LIVE buy really does
  if (x && !x.ok) return g('sellable', false, value, `our executor's buy + test-sell reverts: ${x.error.slice(0, 90)}`);
  if (s.buyTaxBps > t.maxTaxBps || s.sellTaxBps > t.maxTaxBps) return g('sellable', false, value, `buy/sell tax above ${pct(t.maxTaxBps)}`);
  const l = i.limits;
  if (l) {
    if (l.transferOk === false) return g('sellable', false, value, 'wallet-to-wallet transfer fails');
    if ((l.transferTaxBps ?? 0) > t.maxTaxBps) return g('sellable', false, value, `transfer tax ${pct(l.transferTaxBps!)}`);
    if (l.bigSellOk === false) return g('sellable', false, value, 'a larger sell fails (max-tx / size trap)');
    if ((l.bigSellTaxBps ?? 0) > t.maxTaxBps) return g('sellable', false, value, `larger sell tax ${pct(l.bigSellTaxBps!)}`);
  }
  return g('sellable', true, value);
}

export function holdersGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  const h = i.holders;
  if (!h) return g('holders', null, 'indexing');
  const value = `${h.holders} · top10 ${h.top10Bps === null ? 'unknown' : pct(h.top10Bps)}${h.source ? SOURCE_TAG[h.source] : ''}`;
  if (h.holders < t.minHolders) return g('holders', false, value, `fewer than ${t.minHolders} holders`);
  if (h.top10Bps === null) return g('holders', null, value);
  if (h.top10Bps > t.maxTop10Bps) return g('holders', false, value, `top-10 hold over ${pct(t.maxTop10Bps)}`);
  if (h.insiderBps > t.maxInsiderBps) return g('holders', false, value, `creator / owner / LP adder / funder hold ${pct(h.insiderBps)}`);
  return g('holders', true, value);
}

export function tradingGate(i: ScoutInputs, t: ScoutThresholds): Gate {
  if (i.vol24Usd === null || i.buys24 === null || i.sells24 === null) return g('trading', null, '?');
  const tx = i.buys24 + i.sells24;
  const value = `${usd(i.vol24Usd)} · ${tx} trades`;
  if (i.vol24Usd < t.minVol24Usd) return g('trading', false, value, `24 h volume below ${usd(t.minVol24Usd)}`);
  if (tx < t.minTxns24) return g('trading', false, value, `fewer than ${t.minTxns24} trades in 24 h`);
  if (i.buys24 / tx < t.minBuyShare) return g('trading', false, value, `buys only ${Math.round((i.buys24 / tx) * 100)}% of trades`);
  if (i.priceUsd !== null && i.priceMaxUsd && i.priceUsd < i.priceMaxUsd * (1 - t.maxDrawdown))
    return g('trading', false, value, `price ${Math.round((1 - i.priceUsd / i.priceMaxUsd) * 100)}% below its high`);
  return g('trading', true, value);
}

export function historyGate(i: ScoutInputs): Gate {
  if (i.knownScam) return g('history', false, 'scam code', 'same bytecode as a drained token');
  if (i.redFlags === null || i.knownScam === null) return g('history', null, '?');
  if (i.redFlags.length) return g('history', false, `${i.redFlags.length} flag(s)`, i.redFlags.join(', ').slice(0, 120));
  return g('history', true, 'clean');
}

/**
 * Public face is never a fail: many real tokens have no website / X / PR for weeks (or it has to be found
 * by hand), and by the time socials appear the price has often run. Missing or unreachable = pending, so
 * the token stays on the watching list; a found face is a plus in the score.
 */
export function faceGate(i: ScoutInputs): Gate {
  if (i.faceManual) return g('face', true, `${i.faceManual.kind === 'x' ? 'X' : i.faceManual.kind === 'telegram' ? 'TG' : 'web'} (found by hand)`);
  const l = i.links;
  if (!l) return g('face', null, '?');
  const have = [l.websites.length && 'web', l.x.length && 'X', l.telegram.length && 'TG'].filter(Boolean).join(' · ') || 'none';
  if (!l.websites.length && !l.x.length) return { id: 'face', pass: null, value: have, reason: 'no website or X listed yet: search by hand' };
  if (l.websites.length) {
    if (i.websiteUp === null) return g('face', null, have);
    if (!i.websiteUp) return l.x.length ? g('face', true, `${have} (site down)`) : { id: 'face', pass: null, value: have, reason: 'website does not answer over https yet' };
  }
  return g('face', true, have);
}

export function evaluateGates(i: ScoutInputs, t: ScoutThresholds): Gate[] {
  return [ageGate(i, t), poolGate(i, t), lpGate(i, t), contractGate(i), sellableGate(i, t), holdersGate(i, t), tradingGate(i, t), historyGate(i), faceGate(i)];
}

/** Next status from this check's gates. A rug is final; failing `removeAfter` checks in a row removes. */
export function nextStatus(
  gates: Gate[],
  prev: { status: ScoutStatus; failStreak: number; rugged: boolean },
  rugged: boolean,
  removeAfter: number,
): { status: ScoutStatus; failStreak: number; rugged: boolean; failed: Gate | null } {
  if (prev.rugged || rugged) return { status: 'removed', failStreak: prev.failStreak + 1, rugged: true, failed: gates.find((x) => x.pass === false) ?? null };
  const failed = gates.find((x) => x.pass === false) ?? null;
  if (failed) {
    const streak = prev.failStreak + 1;
    return { status: streak >= removeAfter ? 'removed' : 'failed', failStreak: streak, rugged: false, failed };
  }
  if (gates.some((x) => x.pass === null)) return { status: 'watching', failStreak: 0, rugged: false, failed: null };
  return { status: 'passing', failStreak: 0, rugged: false, failed: null };
}

/** 0–100 confidence on top of the gates (shown, never a gate). */
export function scoutScore(x: {
  gates: Gate[];
  verified: boolean | null;
  links: { telegram: string[]; x: string[]; websites: string[] } | null;
  profile: boolean;
  boosted: boolean;
  lockDays: number | null;
  burnedBps: number | null;
  holdersGrowth: number | null;
  volTrend: number | null;
  research: 'legit' | 'unclear' | 'avoid' | null;
}): number {
  let s = 0;
  s += x.gates.filter((g) => g.pass === true).length * 5; // up to 45
  if (x.verified) s += 10;
  if (x.links?.telegram.length) s += 4;
  if (x.links?.x.length && x.links.websites.length) s += 4;
  if (x.profile) s += 4;
  if (x.boosted) s += 3;
  if ((x.burnedBps ?? 0) >= 9000 || (x.lockDays ?? 0) >= 180) s += 10;
  if ((x.holdersGrowth ?? 0) > 0) s += 5;
  if ((x.volTrend ?? 0) > 0) s += 5;
  if (x.research === 'legit') s += 10;
  if (x.research === 'avoid') s -= 30;
  return Math.max(0, Math.min(100, s));
}
