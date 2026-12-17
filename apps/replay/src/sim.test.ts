import { describe, expect, it } from 'vitest';
import { replay, type PathPoint, type ReplayParams } from './sim';

const E18 = 10n ** 18n;
const base: ReplayParams = {
  sizeWei: E18 / 1000n,
  entryDelayBlocks: 2,
  buyTaxBps: 0,
  sellTaxBps: 0,
  exits: { ladder: [{ multiple: 2, fraction: 0.5 }, { multiple: 4, fraction: 0.25 }], stopLossPct: 35, trailPct: 30, maxHoldMs: 60 * 60_000 },
  blockDropPct: 30,
  fromEntryPct: 50,
  blockMs: 450,
  gasPerTxWei: 0n,
  emergencyFill: 'optimistic',
  sellFails: false,
};
// raw reserves (drains, pulls)
const pt = (b: number, bnb: number, tokens = 1_000_000): PathPoint => ({ b, rt: BigInt(tokens) * E18, rq: BigInt(Math.round(bnb * 1e6)) * 10n ** 12n });
// a trade-driven move: price × m on a constant-product pool that starts at 10 BNB / 1M tokens
const px = (b: number, m: number): PathPoint => pt(b, 10 * Math.sqrt(m), Math.round(1_000_000 / Math.sqrt(m)));

describe('replay', () => {
  it('no entry without liquidity at the entry block', () => {
    expect(replay([pt(5, 10)], base)).toEqual({ entered: false, why: 'no-liquidity-at-entry' });
  });

  it('stop-loss fills on the next block at that block\'s reserves', () => {
    const r = replay([px(0, 1), px(10, 0.6), px(11, 0.5)], base);
    if (!r.entered) throw new Error();
    expect(r.exit).toMatch(/^stop-loss/);
    expect(r.holdBlocks).toBe(9); // decided at 10, filled at 11
    expect(Number(r.proceedsWei) / Number(base.sizeWei)).toBeCloseTo(0.5, 1); // filled at block 11's price
  });

  it('take-profit rungs then a trailing stop', () => {
    // price doubles, quadruples, then falls 40% from the peak
    const r = replay([px(0, 1), px(10, 2.2), px(20, 4.4), px(30, 2.6)], base);
    if (!r.entered) throw new Error();
    expect(r.exit).toMatch(/^trailing/);
    expect(r.pnlWei > 0n).toBe(true);
  });

  it('emergency after a drain: optimistic sells the leftovers, conservative gets nothing', () => {
    const path = [pt(0, 10), pt(10, 0.05, 50_000)];
    const opt = replay(path, base);
    const con = replay(path, { ...base, emergencyFill: 'conservative' });
    if (!opt.entered || !con.entered) throw new Error();
    expect(opt.exit).toMatch(/^emergency/);
    expect(con.proceedsWei).toBe(0n);
    expect(opt.proceedsWei > con.proceedsWei).toBe(true);
  });

  it('a token whose sells revert loses the whole stake', () => {
    const r = replay([px(0, 1), px(10, 3)], { ...base, sellFails: true });
    if (!r.entered) throw new Error();
    expect(r.proceedsWei).toBe(0n);
    expect(r.pnlWei).toBe(-base.sizeWei);
  });

  it('time exit when nothing happens', () => {
    const r = replay([pt(0, 10)], { ...base, exits: { ...base.exits, maxHoldMs: 450 * 100 } });
    if (!r.entered) throw new Error();
    expect(r.exit).toMatch(/^time/);
    expect(r.holdBlocks).toBe(101);
  });
});
