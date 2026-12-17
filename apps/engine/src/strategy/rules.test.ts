import { describe, expect, it } from 'vitest';
import type { LaunchCheck } from '../risk/launchChecks';
import { entryGate, simGate, type EntryConfig } from './rules';

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const cfg: EntryConfig = { wbnb: WBNB, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500 };
const L = { source: 'v2' as const, quote: WBNB as `0x${string}`, pool: '0x5f8720679a18533b78c36a262c4a055a58037776' as `0x${string}` };
const C = (o: Partial<LaunchCheck> = {}): LaunchCheck =>
  ({
    launchId: 'x', chainId: 56, token: '0x1', name: null, symbol: null, decimals: 18, checkedAt: 0, n: 1,
    mint: 'no', mintBy: null, upgradeable: false, lp: 'burned', lpBurnedBps: 10000, lpLockedBps: 0, lpDevBps: 0,
    lpLocker: null, lpUnlockAt: null, supplyForged: false, codeHash: null, knownScam: false,
    priceLaunch: 1, priceNow: 1, priceMax: 1, mcapNow: 1, liqNow: 5, liqMax: 5, ...o,
  }) as LaunchCheck;

describe('entry rules', () => {
  it('picks the profile from the owner', () => {
    expect(entryGate(L, 0, C(), 'renounced', 1000, cfg)).toEqual({ profile: 'safe', reasons: [], final: false });
    expect(entryGate(L, 0, C(), 'owned', 1000, cfg).profile).toBe('relaxed');
  });

  it('needs a long lock or a burn', () => {
    const now = Date.now();
    expect(entryGate(L, now, C({ lp: 'locked', lpUnlockAt: now + 86_400_000 }), 'none', now, cfg).reasons).toEqual(['lp-locked']);
    expect(entryGate(L, now, C({ lp: 'locked', lpUnlockAt: Number.MAX_SAFE_INTEGER }), 'none', now, cfg).profile).toBe('safe');
    expect(entryGate(L, now, C({ lp: 'dev-held' }), 'none', now, cfg)).toMatchObject({ reasons: ['lp-dev-held'], final: false });
  });

  it('stops for good on rugs, scam code, wrong quote, age', () => {
    expect(entryGate(L, 0, C({ lp: 'drained' }), 'none', 1, cfg)).toMatchObject({ final: true, reasons: ['lp-drained'] });
    expect(entryGate(L, 0, C({ knownScam: true }), 'none', 1, cfg).final).toBe(true);
    expect(entryGate({ ...L, quote: '0x55d398326f99059ff775485246999027b3197955' }, 0, C(), 'none', 1, cfg).reasons).toContain('quote-not-bnb');
    expect(entryGate(L, 0, C(), 'none', 700_000, cfg).reasons).toContain('too-old');
  });

  it('skips a run-up and checks taxes', () => {
    expect(entryGate(L, 0, C({ priceNow: 3.5 }), 'none', 1, cfg).reasons).toEqual(['ran-up']);
    expect(simGate({ ok: false, stage: 'sell', error: 'x' }, cfg)).toEqual(['sim-sell']);
    expect(simGate({ ok: true, qty: 1n, bnbBack: 1n, buyTaxBps: 1200, sellTaxBps: 0, roundTripBps: 1300, gasBuy: 1, gasSell: 1 }, cfg)).toEqual(['buy-tax']);
  });

  it('zero-tax entry limits refuse any buy or sell tax, pass a tax-free token', () => {
    const zero = { ...cfg, maxBuyTaxBps: 0, maxSellTaxBps: 0 };
    const rt = (buyTaxBps: number, sellTaxBps: number) => ({ ok: true as const, qty: 1n, bnbBack: 1n, buyTaxBps, sellTaxBps, roundTripBps: 50, gasBuy: 1, gasSell: 1 });
    expect(simGate(rt(0, 0), zero)).toEqual([]);
    expect(simGate(rt(1, 0), zero)).toEqual(['buy-tax']);
    expect(simGate(rt(0, 340), zero)).toEqual(['sell-tax']);
    expect(simGate(rt(299, 340), zero)).toEqual(['buy-tax', 'sell-tax']);
  });
});
