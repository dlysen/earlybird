import { describe, expect, it } from 'vitest';
import { checkTradeSizes, effectiveSizes, parseTradeSizes } from './settings';
import { EngineCommand } from './commands';

const ENV = { liveBnb: 0.001, paperBnb: 0.0004, scoutMaxBnb: 0.01, scoutAutoBnb: 0.005, scoutMaxOpen: 3, scoutMinHolders: 150 };

describe('trade sizes', () => {
  it('uses .env when nothing is saved, the saved value when it is', () => {
    expect(effectiveSizes(ENV, {}, 0.1)).toEqual(ENV);
    expect(effectiveSizes(ENV, { liveBnb: 0.02, paperBnb: 0.001 }, 0.1)).toEqual({ ...ENV, liveBnb: 0.02, paperBnb: 0.001 });
  });

  it('never goes above MAX_BNB_PER_TRADE, and the Scout auto buy never above the Scout max', () => {
    expect(effectiveSizes(ENV, { liveBnb: 0.5 }, 0.1).liveBnb).toBe(0.1);
    expect(effectiveSizes(ENV, { scoutMaxBnb: 0.002 }, 0.1).scoutAutoBnb).toBe(0.002);
  });

  it('refuses a save above the per-trade cap, or an auto buy above the Scout max', () => {
    expect(checkTradeSizes(ENV, { liveBnb: 0.05 }, 0.1)).toBeNull();
    expect(checkTradeSizes(ENV, { liveBnb: 0.2 }, 0.1)).toMatch(/MAX_BNB_PER_TRADE/);
    expect(checkTradeSizes(ENV, { scoutMaxBnb: 0.01, scoutAutoBnb: 0.02 }, 0.1)).toMatch(/Scout max/);
  });

  it('Scout max open is a count: not capped by the BNB per-trade cap, whole numbers 1–50', () => {
    expect(effectiveSizes(ENV, { scoutMaxOpen: 8 }, 0.1).scoutMaxOpen).toBe(8);
    expect(checkTradeSizes(ENV, { scoutMaxOpen: 8 }, 0.1)).toBeNull();
    expect(parseTradeSizes({ scoutMaxOpen: 0 })).toEqual({});
    expect(parseTradeSizes({ scoutMaxOpen: 2.5 })).toEqual({});
    // Scout holder floor: a count, never capped by MAX_BNB_PER_TRADE
    expect(effectiveSizes(ENV, {}, 0.1).scoutMinHolders).toBe(150);
    expect(effectiveSizes(ENV, { scoutMinHolders: 1000 }, 0.1).scoutMinHolders).toBe(1000);
    expect(checkTradeSizes(ENV, { scoutMinHolders: 1000 }, 0.1)).toBeNull();
    expect(parseTradeSizes({ scoutMinHolders: 0 })).toEqual({});
    expect(parseTradeSizes({ scoutMinHolders: 99.5 })).toEqual({});
    expect(parseTradeSizes({ scoutMaxOpen: 51 })).toEqual({});
  });

  it('treats a bad stored value as no override', () => {
    expect(parseTradeSizes(null)).toEqual({});
    expect(parseTradeSizes('{"liveBnb":0.003}')).toEqual({ liveBnb: 0.003 });
    expect(parseTradeSizes({ liveBnb: -1 })).toEqual({});
    expect(parseTradeSizes({ maxBnbPerTrade: 5 })).toEqual({}); // caps can't be smuggled in
  });

  it('the trade-sizes command carries sizes only', () => {
    const base = { id: 'abcdefgh1', by: 'dashboard@x', at: 1, cmd: 'trade-sizes' };
    expect(EngineCommand.safeParse({ ...base, sizes: { liveBnb: 0.002 } }).success).toBe(true);
    const r = EngineCommand.safeParse({ ...base, sizes: { MAX_BNB_PER_TRADE: 1 } });
    expect(r.success && r.data.cmd === 'trade-sizes').toBe(false);
  });
});
