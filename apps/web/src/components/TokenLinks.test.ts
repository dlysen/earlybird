import { describe, expect, it } from 'vitest';
import { dexscreenerUrl, tokenLinkItems } from './TokenLinks';

const T = '0x1234567890abcdef1234567890ABCDEF12345678';
const labels = (x: { label: string }[]) => x.map((i) => i.label);

describe('TokenLinks', () => {
  it('always gives a DexScreener chart from the token address', () => {
    expect(tokenLinkItems(null, T).map((i) => i.u)).toEqual([dexscreenerUrl(T)]);
    expect(tokenLinkItems(null, 'not-an-address')).toEqual([]);
  });

  it('shows the first https website / X / Telegram, never http or javascript links', () => {
    const items = tokenLinkItems({ websites: ['http://a.io', 'https://b.io'], x: ['javascript:alert(1)'], telegram: ['https://t.me/x'], dexscreener: 'https://dexscreener.com/bsc/pair' }, T);
    expect(labels(items)).toEqual(['Website', 'Telegram', 'DexScreener']);
    expect(items[0]!.u).toBe('https://b.io');
    expect(items[2]!.u).toBe('https://dexscreener.com/bsc/pair');
  });
});
