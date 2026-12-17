/**
 * Exit rules (spec §7.7), pure so they can be unit-tested and replayed.
 *
 * `multiple` = what the open tokens would fetch per token right now (after the measured sell tax)
 * divided by what they cost per token at entry. 2 = doubled, 0.65 = down 35%.
 *
 * Order each block: emergency → stop-loss → take-profit rungs → trailing stop (after the first
 * rung) → time exit.
 */

import type { SellOrder, SellOrderSpec } from '@lh/shared';

export type Rung = { multiple: number; fraction: number };

export type ExitParams = {
  ladder: Rung[];
  stopLossPct: number; // 35 = sell all at -35%
  trailPct: number; // 30 = after the first rung, sell all 30% below the peak multiple
  maxHoldMs: number;
};

export type ExitState = {
  qty0: bigint; // tokens bought
  qtyOpen: bigint;
  rungsHit: number;
  peakMultiple: number;
  openedAt: number;
};

export type ExitReason = 'emergency' | 'stop-loss' | 'take-profit' | 'trailing' | 'time' | 'manual' | 'order';

export type ExitDecision = { sellQty: bigint; reason: ExitReason; detail: string; rungsHit: number } | null;

/** "2:0.5,4:0.25" → rungs sorted by multiple; fractions of the original quantity. */
export function parseLadder(s: string): Rung[] {
  const rungs = s
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [m, f] = p.split(':').map(Number);
      if (!(m! > 1) || !(f! > 0 && f! <= 1)) throw new Error(`bad TP rung "${p}" (want multiple>1 : fraction 0-1)`);
      return { multiple: m!, fraction: f! };
    })
    .sort((a, b) => a.multiple - b.multiple);
  if (rungs.reduce((s, r) => s + r.fraction, 0) > 1 + 1e-9) throw new Error('TP ladder sells more than 100%');
  return rungs;
}

/** The first active sell order whose condition holds now (Scout positions), or null. */
export function dueOrder(orders: readonly SellOrder[] | undefined, m: { now: number; multiple: number; priceUsd: number | null }): SellOrder | null {
  for (const o of orders ?? []) {
    if (o.status !== 'active') continue;
    if (o.kind === 'time' && m.now >= o.atMs) return o;
    if (o.kind === 'gain' && Number.isFinite(m.multiple) && (o.gainPct > 0 ? m.multiple >= 1 + o.gainPct / 100 : m.multiple <= 1 + o.gainPct / 100)) return o;
    if (o.kind === 'price' && m.priceUsd !== null && (o.dir === 'above' ? m.priceUsd >= o.priceUsd : m.priceUsd <= o.priceUsd)) return o;
  }
  return null;
}

export function orderText(o: SellOrderSpec): string {
  const what =
    o.kind === 'time' ? `time ${new Date(o.atMs).toISOString().slice(0, 16).replace('T', ' ')} UTC` : o.kind === 'gain' ? `${o.gainPct > 0 ? '+' : ''}${o.gainPct}%` : `price ${o.dir} $${o.priceUsd}`;
  return `order: ${what} → sell ${o.sellPct}%`;
}

const part = (qty: bigint, fraction: number) => (qty * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;

export function decideExit(
  p: ExitParams,
  s: ExitState,
  multiple: number,
  now: number,
  emergency: string | null,
): ExitDecision {
  if (s.qtyOpen <= 0n) return null;
  if (emergency) return { sellQty: s.qtyOpen, reason: 'emergency', detail: emergency, rungsHit: s.rungsHit };
  if (multiple <= 1 - p.stopLossPct / 100)
    return { sellQty: s.qtyOpen, reason: 'stop-loss', detail: `${fmt(multiple)} ≤ ${fmt(1 - p.stopLossPct / 100)}`, rungsHit: s.rungsHit };

  // every rung reached at once sells together
  let rungs = s.rungsHit;
  let qty = 0n;
  while (rungs < p.ladder.length && multiple >= p.ladder[rungs]!.multiple) {
    qty += part(s.qty0, p.ladder[rungs]!.fraction);
    rungs++;
  }
  if (rungs > s.rungsHit) {
    const sellQty = qty > s.qtyOpen ? s.qtyOpen : qty;
    if (sellQty > 0n) return { sellQty, reason: 'take-profit', detail: `${fmt(multiple)} ≥ ${p.ladder[rungs - 1]!.multiple}x`, rungsHit: rungs };
  }

  const peak = Math.max(s.peakMultiple, multiple);
  if (s.rungsHit > 0 && multiple <= peak * (1 - p.trailPct / 100))
    return { sellQty: s.qtyOpen, reason: 'trailing', detail: `${fmt(multiple)} is ${p.trailPct}% below peak ${fmt(peak)}`, rungsHit: s.rungsHit };

  if (now - s.openedAt >= p.maxHoldMs) return { sellQty: s.qtyOpen, reason: 'time', detail: `held ${Math.round((now - s.openedAt) / 60_000)} min`, rungsHit: s.rungsHit };
  return null;
}

/**
 * Pool-level emergency signals from one block's reserves. `prevQuote` = last block's quote reserve,
 * `entryQuote` = at entry. Returns a reason or null.
 */
export function emergencyOf(
  r: { quote: bigint; prevQuote: bigint | null; entryQuote: bigint; tokenReserve: bigint; tokenSupply: bigint | null },
  p: { blockDropPct: number; fromEntryPct: number },
): string | null {
  if (r.tokenSupply !== null && r.tokenSupply > 0n && r.tokenReserve > r.tokenSupply) return 'forged supply in the pool';
  if (r.prevQuote !== null && r.prevQuote > 0n && r.quote * 100n < r.prevQuote * BigInt(100 - p.blockDropPct))
    return `pool BNB fell ${pctDrop(r.quote, r.prevQuote)}% in one block`;
  if (r.entryQuote > 0n && r.quote * 100n < r.entryQuote * BigInt(100 - p.fromEntryPct))
    return `pool BNB ${pctDrop(r.quote, r.entryQuote)}% below entry`;
  return null;
}

const pctDrop = (now: bigint, was: bigint) => (was > 0n ? Number(((was - now) * 100n) / was) : 0);
const fmt = (m: number) => `${m.toFixed(2)}x`;
