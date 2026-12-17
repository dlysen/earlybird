import { describe, expect, it } from 'vitest';
import { decideExit, emergencyOf, parseLadder, type ExitParams, type ExitState } from './exits';
import { dueOrder } from './exits';

const P: ExitParams = { ladder: parseLadder('2:0.5,4:0.25'), stopLossPct: 35, trailPct: 30, maxHoldMs: 3_600_000 };
const S = (o: Partial<ExitState> = {}): ExitState => ({ qty0: 1000n, qtyOpen: 1000n, rungsHit: 0, peakMultiple: 1, openedAt: 0, ...o });

describe('exits', () => {
  it('parses and validates the ladder', () => {
    expect(parseLadder('4:0.25, 2:0.5')).toEqual([
      { multiple: 2, fraction: 0.5 },
      { multiple: 4, fraction: 0.25 },
    ]);
    expect(() => parseLadder('2:0.7,4:0.5')).toThrow(/more than 100%/);
    expect(() => parseLadder('0.5:0.5')).toThrow(/bad TP rung/);
  });

  it('holds between the stop and the first rung', () => {
    expect(decideExit(P, S(), 1.5, 1000, null)).toBeNull();
    expect(decideExit(P, S(), 0.66, 1000, null)).toBeNull();
  });

  it('stops out at -35%', () => {
    expect(decideExit(P, S(), 0.65, 1000, null)).toMatchObject({ reason: 'stop-loss', sellQty: 1000n });
  });

  it('takes profit rung by rung, and both rungs at once on a jump', () => {
    expect(decideExit(P, S(), 2.1, 1000, null)).toMatchObject({ reason: 'take-profit', sellQty: 500n, rungsHit: 1 });
    expect(decideExit(P, S({ qtyOpen: 500n, rungsHit: 1, peakMultiple: 2.1 }), 4.2, 1000, null)).toMatchObject({ sellQty: 250n, rungsHit: 2 });
    expect(decideExit(P, S(), 5, 1000, null)).toMatchObject({ reason: 'take-profit', sellQty: 750n, rungsHit: 2 });
  });

  it('trails only after the first rung', () => {
    expect(decideExit(P, S({ peakMultiple: 1.9 }), 1.2, 1000, null)).toBeNull();
    expect(decideExit(P, S({ qtyOpen: 250n, rungsHit: 2, peakMultiple: 6 }), 4.1, 1000, null)).toMatchObject({ reason: 'trailing', sellQty: 250n });
    expect(decideExit(P, S({ qtyOpen: 250n, rungsHit: 2, peakMultiple: 6 }), 4.3, 1000, null)).toBeNull();
  });

  it('exits on time and on emergencies first', () => {
    expect(decideExit(P, S(), 1.1, 3_600_000, null)).toMatchObject({ reason: 'time' });
    expect(decideExit(P, S(), 3, 1000, 'pool drained')).toMatchObject({ reason: 'emergency', sellQty: 1000n });
  });

  it('flags pool emergencies', () => {
    const p = { blockDropPct: 30, fromEntryPct: 50 };
    const E = 10n ** 18n;
    expect(emergencyOf({ quote: 10n * E, prevQuote: 10n * E, entryQuote: 10n * E, tokenReserve: 5n, tokenSupply: 10n }, p)).toBeNull();
    expect(emergencyOf({ quote: 6n * E, prevQuote: 10n * E, entryQuote: 10n * E, tokenReserve: 5n, tokenSupply: 10n }, p)).toMatch(/40% in one block/);
    expect(emergencyOf({ quote: 4n * E, prevQuote: 5n * E, entryQuote: 10n * E, tokenReserve: 5n, tokenSupply: 10n }, p)).toMatch(/60% below entry/);
    expect(emergencyOf({ quote: 10n * E, prevQuote: 10n * E, entryQuote: 10n * E, tokenReserve: 50n, tokenSupply: 10n }, p)).toMatch(/forged/);
  });
});

describe('dueOrder', () => {
  const base = { id: 'o', status: 'active' as const, createdAt: 0, by: 'x', sellPct: 50 };
  it('time, gain (and a negative gain as a stop), price above / below', () => {
    expect(dueOrder([{ ...base, kind: 'time', atMs: 100 }], { now: 99, multiple: 1, priceUsd: null })).toBeNull();
    expect(dueOrder([{ ...base, kind: 'time', atMs: 100 }], { now: 100, multiple: 1, priceUsd: null })?.id).toBe('o');
    expect(dueOrder([{ ...base, kind: 'gain', gainPct: 50 }], { now: 0, multiple: 1.49, priceUsd: null })).toBeNull();
    expect(dueOrder([{ ...base, kind: 'gain', gainPct: 50 }], { now: 0, multiple: 1.5, priceUsd: null })).not.toBeNull();
    expect(dueOrder([{ ...base, kind: 'gain', gainPct: -30 }], { now: 0, multiple: 0.71, priceUsd: null })).toBeNull();
    expect(dueOrder([{ ...base, kind: 'gain', gainPct: -30 }], { now: 0, multiple: 0.7, priceUsd: null })).not.toBeNull();
    expect(dueOrder([{ ...base, kind: 'price', priceUsd: 2, dir: 'above' }], { now: 0, multiple: 1, priceUsd: null })).toBeNull();
    expect(dueOrder([{ ...base, kind: 'price', priceUsd: 2, dir: 'above' }], { now: 0, multiple: 1, priceUsd: 2 })).not.toBeNull();
    expect(dueOrder([{ ...base, kind: 'price', priceUsd: 2, dir: 'below' }], { now: 0, multiple: 1, priceUsd: 2.1 })).toBeNull();
    expect(dueOrder([{ ...base, kind: 'price', priceUsd: 2, dir: 'below' }], { now: 0, multiple: 1, priceUsd: 1.9 })).not.toBeNull();
    expect(dueOrder([{ ...base, status: 'done', kind: 'time', atMs: 1 }], { now: 5, multiple: 1, priceUsd: null })).toBeNull();
  });
});
