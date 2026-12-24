import { describe, expect, it } from 'vitest';
import { pickSuffixes, type SuffixStat } from './learnSuffix';

const rule = { minTokens: 20, minTrappedPct: 25 };
const st = (suffix: string, tokens: number, pnlBnb: number, trappedTokens: number): SuffixStat => ({ suffix, tokens, positions: tokens * 3, pnlWei: BigInt(Math.round(pnlBnb * 1e18)), trappedTokens });

describe('pickSuffixes', () => {
  it('flags a suffix we lose on with many traps', () => {
    const r = pickSuffixes([st('ABCD', 30, -0.05, 12)], new Set(), rule, 7);
    expect(r).toHaveLength(1);
    expect(r[0]!.suffix).toBe('abcd');
    expect(r[0]!.reason).toContain('lost -0.0500 BNB over 30 tokens');
  });

  it('never flags a profitable suffix, however often it rugs (Flap 7777 on paper)', () => {
    expect(pickSuffixes([st('7777', 100, 0.22, 63)], new Set(), rule, 7)).toEqual([]);
  });

  it('needs enough tokens and enough traps', () => {
    expect(pickSuffixes([st('aaaa', 10, -0.1, 9), st('bbbb', 40, -0.1, 4)], new Set(), rule, 7)).toEqual([]);
  });

  it('skips suffixes that already have a flag row (one the admin switched off stays off)', () => {
    expect(pickSuffixes([st('abcd', 30, -0.05, 12)], new Set(['abcd']), rule, 7)).toEqual([]);
  });
});
