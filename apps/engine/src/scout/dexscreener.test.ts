import { describe, expect, it } from 'vitest';
import { bestWbnbPair, parseCandidates, parsePairs, sortLinks } from './dexscreener';

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const TOK = '0x' + 'a'.repeat(40);
const pair = (o: Record<string, unknown> = {}) => ({
  chainId: 'bsc',
  dexId: 'pancakeswap',
  url: 'https://dexscreener.com/bsc/0xpair',
  pairAddress: '0x' + '1'.repeat(40),
  labels: ['v2'],
  baseToken: { address: TOK.toUpperCase().replace('0X', '0x'), name: 'Alpha'.repeat(30), symbol: 'ALP' },
  quoteToken: { address: WBNB, symbol: 'WBNB' },
  priceUsd: '0.012',
  txns: { h24: { buys: 120, sells: 80 } },
  volume: { h24: 45000 },
  liquidity: { usd: 60000 },
  marketCap: 1200000,
  pairCreatedAt: 1_700_000_000_000,
  info: {
    websites: [{ url: 'https://alpha.io' }, { url: 'javascript:alert(1)' }],
    socials: [{ type: 'twitter', url: 'https://x.com/alpha' }, { type: 'telegram', url: 'https://t.me/alpha' }, { type: 'discord', url: 'https://discord.gg/a' }],
  },
  ...o,
});

describe('DexScreener parsing', () => {
  it('parses a pair, caps text, lowercases addresses, sorts links', () => {
    const [p] = parsePairs({ pairs: [pair()] });
    expect(p).toMatchObject({ token: TOK, quote: WBNB, priceUsd: 0.012, buys24: 120, sells24: 80, vol24Usd: 45000, liqUsd: 60000, mcapUsd: 1200000 });
    expect(p!.name!.length).toBe(64);
    expect(p!.links).toEqual({ websites: ['https://alpha.io'], x: ['https://x.com/alpha'], telegram: ['https://t.me/alpha'], other: ['https://discord.gg/a'], dexscreener: 'https://dexscreener.com/bsc/0xpair' });
  });

  it('drops other chains, bad addresses and junk', () => {
    expect(parsePairs([pair({ chainId: 'ethereum' }), pair({ pairAddress: 'nope' }), 42, null])).toEqual([]);
    expect(parsePairs('<html>')).toEqual([]);
  });

  it('keeps only a dexscreener.com page link', () => {
    expect(sortLinks([], 'https://evil.example/x').dexscreener).toBeNull();
    expect(sortLinks([{ url: 'https://twitter.com/a' }]).x).toEqual(['https://twitter.com/a']);
  });

  it('candidates: BSC only, deduped, profile and boost flags merged', () => {
    const c = parseCandidates(
      [{ chainId: 'bsc', tokenAddress: TOK }, { chainId: 'solana', tokenAddress: 'So1' }, { chainId: 'bsc', tokenAddress: 'bad' }],
      [[{ chainId: 'bsc', tokenAddress: TOK.toUpperCase().replace('0X', '0x') }], { not: 'a list' }],
    );
    expect(c).toEqual([{ token: TOK, profile: true, boost: true }]);
  });

  it('best pair: PancakeSwap V2 against WBNB with the most liquidity', () => {
    const pairs = parsePairs([
      pair({ pairAddress: '0x' + '2'.repeat(40), liquidity: { usd: 10 } }),
      pair({ pairAddress: '0x' + '3'.repeat(40), liquidity: { usd: 99999 }, labels: ['v3'] }),
      pair({ pairAddress: '0x' + '4'.repeat(40), liquidity: { usd: 5000 } }),
      pair({ pairAddress: '0x' + '5'.repeat(40), liquidity: { usd: 9e9 }, dexId: 'biswap' }),
    ]);
    expect(bestWbnbPair(pairs, TOK, WBNB)?.pair).toBe('0x' + '4'.repeat(40));
    expect(bestWbnbPair(pairs, '0x' + 'b'.repeat(40), WBNB)).toBeNull();
  });
});
