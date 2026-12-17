import { describe, expect, it } from 'vitest';
import { bnbToUsdt, byAddress, minTokensPerUsdt, planLots, usdtToBnb, type Candidate } from './book';
import type { Address } from 'viem';

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const U = (n: number) => 10n ** 18n * BigInt(n);
const lim = { maxUsers: 3, maxUsdtWei: U(100), maxLots: 2 };

describe('planLots', () => {
  it('sorts each lot strictly ascending (the contract reverts otherwise)', () => {
    const c: Candidate[] = [a(9), a(2), a(5)].map((user) => ({ user, usdt: U(1) }));
    const [lot] = planLots(c, lim);
    expect(lot!.users).toEqual([a(2), a(5), a(9)]);
    expect(lot!.usdt).toBe(U(3));
  });

  it('mixed-case addresses sort numerically', () => {
    const x = '0xABCDEF0000000000000000000000000000000001' as Address;
    const y = '0xabcdef0000000000000000000000000000000002' as Address;
    expect(byAddress(x, y)).toBe(-1);
  });

  it('splits by users per lot and caps the number of lots', () => {
    const c = Array.from({ length: 8 }, (_, i) => ({ user: a(i + 1), usdt: U(1) }));
    const lots = planLots(c, lim);
    expect(lots.map((l) => l.users.length)).toEqual([3, 3]); // 2 users wait for the next launch
  });

  it('splits by USDT per lot; a single big user still gets a lot', () => {
    const c = [
      { user: a(1), usdt: U(60) },
      { user: a(2), usdt: U(60) },
      { user: a(3), usdt: U(500) },
    ];
    const lots = planLots(c, { ...lim, maxLots: 3 });
    expect(lots.map((l) => l.usdt)).toEqual([U(60), U(60), U(500)]);
  });

  it('rotation changes who goes first, so nobody is always left out', () => {
    const c = Array.from({ length: 5 }, (_, i) => ({ user: a(i + 1), usdt: U(1) }));
    const one = { ...lim, maxLots: 1 };
    const seen = new Set<string>();
    for (let r = 0; r < 5; r += 3) for (const u of planLots(c, one, r)[0]!.users) seen.add(u);
    expect(seen.size).toBe(5);
  });

  it('skips zero sizes and returns nothing when nobody is eligible', () => {
    expect(planLots([{ user: a(1), usdt: 0n }], lim)).toEqual([]);
    expect(planLots([], lim)).toEqual([]);
  });
});

describe('pricing', () => {
  // 600 USDT : 1 WBNB
  const price = { rUsdt: U(600_000), rWbnb: U(1_000) };

  it('converts USDT <-> BNB at the pair reserves', () => {
    expect(usdtToBnb(U(600), price)).toBe(U(1));
    expect(bnbToUsdt(U(1), price)).toBe(U(600));
    expect(usdtToBnb(U(1), { rUsdt: 0n, rWbnb: 0n })).toBe(0n);
  });

  it('turns a sim (tokens per BNB) into minTokensPerUsdt with slippage', () => {
    // sim: 1 BNB -> 6000 tokens, so 10 tokens per USDT; 15% slippage -> 8.5
    const m = minTokensPerUsdt(U(6000), U(1), price, 1500);
    expect(m).toBe((10n * 10n ** 18n * 8500n) / 10_000n);
  });

  it('never returns 0 (the contract refuses a missing price floor)', () => {
    expect(minTokensPerUsdt(0n, U(1), price, 1500)).toBe(1n);
    expect(minTokensPerUsdt(U(1), 0n, price, 1500)).toBe(1n);
  });
});
