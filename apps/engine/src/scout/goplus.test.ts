import { describe, expect, it, vi } from 'vitest';
import { GoPlus, goplusInsiderPct, goplusTop10Pct, parseGoPlus } from './goplus';

const TOKEN = '0x1448724a22bc902a97f23671f80bd30548ef497f';
const POOL = '0xa9fb08eb937fcf130720c40c309a5f55d68a4e21';
const w = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const h = (address: string, percent: number, o: { c?: 1; l?: 1; tag?: string } = {}) => ({ address, tag: o.tag ?? '', is_contract: o.c ?? 0, balance: '1', percent: String(percent), is_locked: o.l ?? 0 });

/** Shaped like GoPlus's answer for 灵羊 (2026-12-08): burn 15% (owner = dead), pool 10.32%, then wallets. */
const lingyang = (holders = [h('0x000000000000000000000000000000000000dead', 0.15, { l: 1 }), h(POOL, 0.1032, { c: 1, tag: 'PancakeV2' }), ...[1.38, 0.82, 0.78, 0.77, 0.76, 0.75, 0.75, 0.67].map((p, i) => h(w(i + 1), p / 100))]) => ({
  code: 1,
  message: 'OK',
  result: {
    [TOKEN]: { holder_count: '36325', holders, creator_address: w(99), creator_percent: '0.000000', owner_address: '0x000000000000000000000000000000000000dead', owner_percent: '0.15' },
  },
});

describe('GoPlus holders', () => {
  it('parses the count, top holders (in %) and insider fields', () => {
    const g = parseGoPlus(lingyang(), TOKEN)!;
    expect(g.holders).toBe(36325);
    expect(g.top).toHaveLength(10);
    expect(g.top[0]).toMatchObject({ pct: 15, locked: true });
    expect(g.ownerAddress).toBe('0x000000000000000000000000000000000000dead');
  });

  it('top-10 leaves out the pool, burn and locked; missing places count as the smallest share (upper bound)', () => {
    const g = parseGoPlus(lingyang(), TOKEN)!;
    // 8 wallets = 6.68%, plus 2 missing places at the smallest listed share 0.67% → 8.02%
    expect(goplusTop10Pct(g, { token: TOKEN, pool: POOL })).toBeCloseTo(8.02, 2);
    // a DEX-tagged contract counts as a pool even when the pool address isn't known
    expect(goplusTop10Pct(g, { token: TOKEN, pool: w(500) })).toBeCloseTo(8.02, 2);
    // an untagged contract (a CEX wallet, a vault) still counts as a holder
    const c = parseGoPlus(lingyang([h(w(7), 0.4, { c: 1 }), ...Array.from({ length: 9 }, (_, i) => h(w(20 + i), 0.01))]), TOKEN)!;
    expect(goplusTop10Pct(c, { token: TOKEN, pool: POOL })).toBeCloseTo(49, 1);
    expect(goplusTop10Pct(parseGoPlus(lingyang([]), TOKEN)!, { token: TOKEN, pool: POOL })).toBeNull();
  });

  it('insiders: the creator, and the owner unless ownership sits with a burn address', () => {
    expect(goplusInsiderPct(parseGoPlus(lingyang(), TOKEN)!)).toBe(0); // owner = dead: its 15% is the burn
    const live = lingyang();
    Object.assign(live.result[TOKEN]!, { owner_address: w(5), owner_percent: '0.08', creator_percent: '0.02' });
    expect(goplusInsiderPct(parseGoPlus(live, TOKEN)!)).toBeCloseTo(8, 5);
  });

  it('junk is dropped: bad addresses, shares outside 0–1, no result', () => {
    const g = parseGoPlus(lingyang([h('nope', 0.1), h(w(1), 1.5), h(w(2), 0.05)]), TOKEN)!;
    expect(g.top.map((x) => x.address)).toEqual([w(2)]);
    expect(parseGoPlus({ code: 1, result: {} }, TOKEN)).toBeNull();
    expect(parseGoPlus(null, TOKEN)).toBeNull();
  });

  it('client: caches per token, throws on an API error code', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(lingyang())));
    const gp = new GoPlus({ fetch: fetch as never, sleep: async () => {} });
    expect((await gp.holders(TOKEN))?.holders).toBe(36325);
    await gp.holders(TOKEN);
    expect(fetch).toHaveBeenCalledTimes(1);
    const bad = new GoPlus({ fetch: (async () => new Response(JSON.stringify({ code: 4029, message: 'too many requests' }))) as never, sleep: async () => {} });
    await expect(bad.holders(TOKEN)).rejects.toThrow(/too many requests/);
  });
});
