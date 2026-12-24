import { EB_EXECUTOR_ABI } from '@lh/chain';
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeReceipt, mergeFill, pickLots, sellBps, type Fill } from './live';

const EX = '0x1111111111111111111111111111111111111111' as Address;
const TOKEN = '0x3333333333333333333333333333333333333333' as Address;
const U1 = '0x00000000000000000000000000000000000000a1' as Address;
const price = { rUsdt: 600n * 10n ** 21n, rWbnb: 10n ** 21n }; // 600 USDT per BNB

const log = (name: 'Bought' | 'Joined' | 'Skipped' | 'Sold', args: Record<string, unknown>, types: { name: string; type: string }[], indexed: Record<string, unknown>) => ({
  address: EX,
  topics: encodeEventTopics({ abi: EB_EXECUTOR_ABI, eventName: name, args: indexed as never }) as [Hex, ...Hex[]],
  data: encodeAbiParameters(types, types.map((t) => args[t.name]) as never),
});

describe('decodeReceipt', () => {
  it('reads a buyFor: lot, tokens, shares, USDT in, joiners and skip reasons', () => {
    const logs = [
      log('Skipped', { reason: 3 }, [{ name: 'reason', type: 'uint8' }], { lotId: 7n, user: U1 }),
      log('Joined', { usdtIn: 10n ** 18n, shares: 5n }, [{ name: 'usdtIn', type: 'uint256' }, { name: 'shares', type: 'uint256' }], { lotId: 7n, user: U1 }),
      log(
        'Bought',
        { usdtIn: 600n * 10n ** 18n, tokensKept: 1000n, sharesMinted: 1000n * 10n ** 6n, usdtBack: 60n * 10n ** 18n, buyTaxBps: 0n, sellTaxBps: 25n, roundTripBps: 60n },
        ['usdtIn', 'tokensKept', 'sharesMinted', 'usdtBack', 'buyTaxBps', 'sellTaxBps', 'roundTripBps'].map((name) => ({ name, type: 'uint256' })),
        { lotId: 7n, token: TOKEN },
      ),
      { address: '0x9999999999999999999999999999999999999999' as Address, topics: ['0x00'] as [Hex], data: '0x' as Hex }, // someone else's log
    ];
    const r = decodeReceipt({ logs } as never, EX, price);
    expect(r).toMatchObject({ lotIds: [7n], tokensOut: 1000n, sharesMinted: 10n ** 9n, usdtIn: 600n * 10n ** 18n, users: 1, skipped: { 'low-balance': 1 }, sellTaxBps: 25, roundTripBps: 60 });
    expect(r.testBack).toBe(10n ** 17n); // 60 USDT = 0.1 BNB
  });

  it('reads a sellLot as USDT out and its BNB equivalent', () => {
    const logs = [
      log(
        'Sold',
        { sharesSold: 1n, tokensSold: 1n, usdtOut: 1200n * 10n ** 18n, emergency: false },
        [{ name: 'sharesSold', type: 'uint256' }, { name: 'tokensSold', type: 'uint256' }, { name: 'usdtOut', type: 'uint256' }, { name: 'emergency', type: 'bool' }],
        { lotId: 2n, token: TOKEN },
      ),
    ];
    expect(decodeReceipt({ logs } as never, EX, price)).toMatchObject({ lotIds: [2n], usdtOut: 1200n * 10n ** 18n, amountOut: 2n * 10n ** 18n });
  });
});

describe('mergeFill', () => {
  it('sums the lots of one launch', () => {
    const base = { ok: true as const, hash: '0x01' as Hex, block: 1n, gasPrice: 0n, gasPriceWei: 1n, firstBuilder: 'a', inclusionMs: 5 };
    const a: Extract<Fill, { ok: true }> = { ...base, gasUsed: 100n, tokensOut: 10n, usdtIn: 5n, users: 2, lotIds: [1n], skipped: { 'daily-cap': 1 }, sellTaxBps: 10 };
    const b: Extract<Fill, { ok: true }> = { ...base, gasUsed: 50n, tokensOut: 4n, usdtIn: 3n, users: 1, lotIds: [2n], skipped: { 'daily-cap': 2, allowance: 1 }, sellTaxBps: 30 };
    expect(mergeFill(a, b)).toMatchObject({ gasUsed: 150n, tokensOut: 14n, usdtIn: 8n, users: 3, lotIds: [1n, 2n], skipped: { 'daily-cap': 3, allowance: 1 }, sellTaxBps: 30, hash: '0x01' });
  });
});

describe('per-position sells (several positions in one token)', () => {
  const lots: [bigint, { open: bigint }][] = [
    [1n, { open: 100n }],
    [2n, { open: 0n }],
    [3n, { open: 50n }],
  ];
  it('sells only the position\'s own open lots', () => {
    expect(pickLots(lots, [3n]).map(([id]) => id)).toEqual([3n]);
    expect(pickLots(lots, [2n])).toEqual([]); // already sold
    expect(pickLots(lots).map(([id]) => id)).toEqual([1n, 3n]); // no lot ids: every open lot
  });
  it('sizes a part sale against the position, not the whole token', () => {
    expect(sellBps(25n, 50n)).toBe(5_000);
    expect(sellBps(0n, 50n)).toBe(10_000);
    expect(sellBps(80n, 50n)).toBe(10_000);
  });
});
