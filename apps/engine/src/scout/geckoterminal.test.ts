import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GeckoTerminal, parseGeckoPools, parseGeckoHolders } from './geckoterminal';

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const fixture = JSON.parse(readFileSync(new URL('./geckoterminal.fixture.json', import.meta.url), 'utf8')) as { data: Record<string, any>[] };

describe('GeckoTerminal parsing', () => {
  it('keeps PancakeSwap V2 pools with WBNB on one side and returns the other token', () => {
    const pools = parseGeckoPools(fixture, WBNB);
    expect(pools).toHaveLength(3); // the two USDT-only pools are dropped
    expect(pools[0]).toMatchObject({ token: '0x55d398326f99059ff775485246999027b3197955', dex: 'pancakeswap_v2', liqUsd: 13456831.0856 });
    expect(pools[0]!.createdAt).toBe(Date.parse('2021-07-15T07:20:16Z'));
    for (const p of pools) expect(p.token).not.toBe(WBNB);
  });

  it('drops other dexes, other chains, bad addresses and junk', () => {
    const one = structuredClone(fixture.data[1]!);
    const v3 = structuredClone(one);
    v3.relationships.dex.data.id = 'pancakeswap-v3-bsc';
    const eth = structuredClone(one);
    eth.relationships.base_token.data.id = 'eth_' + eth.relationships.base_token.data.id.slice(4);
    const bad = structuredClone(one);
    bad.attributes.address = 'nope';
    expect(parseGeckoPools({ data: [v3, eth, bad, 42, null] }, WBNB)).toEqual([]);
    expect(parseGeckoPools({ status: { error_code: 429 } }, WBNB)).toEqual([]);
    expect(parseGeckoPools(null, WBNB)).toEqual([]);
  });
});

describe('GeckoTerminal holders', () => {
  const info = (holders: unknown) => ({ data: { id: 'bsc_0x1', type: 'token', attributes: { address: '0x1', holders, developer_holding_percentage: null } } });
  it('reads the count, the top-10 share and the update time', () => {
    expect(parseGeckoHolders(info({ count: 36318, distribution_percentage: { top_10: '32.1124', '11_30': '10.5' }, last_updated: '2026-12-07T20:07:15Z' }))).toEqual({
      holders: 36318,
      top10Pct: 32.1124,
      devPct: null,
      updatedAt: Date.parse('2026-12-07T20:07:15Z'),
    });
  });
  it('null when there is no holder data, junk otherwise ignored', () => {
    expect(parseGeckoHolders(info(null))).toBeNull();
    expect(parseGeckoHolders(info({ count: 0 }))).toBeNull();
    expect(parseGeckoHolders({ nope: 1 })).toBeNull();
    expect(parseGeckoHolders(info({ count: 500, distribution_percentage: { top_10: '140' } }))?.top10Pct).toBeNull();
    // GT's placeholder before it has a breakdown: count kept, top-10 unknown
    expect(parseGeckoHolders(info({ count: 6036, distribution_percentage: { top_10: '0.0', rest: '100.0' } }))).toMatchObject({ holders: 6036, top10Pct: null });
  });
});

describe('GeckoTerminal client', () => {
  const resp = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it('pages until an empty page, dedupes tokens, spaces calls', async () => {
    const urls: string[] = [];
    const pages = [fixture, fixture, { data: [] }];
    const g = new GeckoTerminal(WBNB, {
      pages: 5,
      spacingMs: 1,
      sleep: async () => {},
      fetch: (async (u: string) => (urls.push(u), resp(200, pages[urls.length - 1]))) as typeof fetch,
    });
    const c = await g.candidates();
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain('/networks/bsc/dexes/pancakeswap_v2/pools?sort=h24_volume_usd_desc&page=1');
    expect(c).toHaveLength(3);
  });

  it('a rate limit waits, then ends the run with what it has', async () => {
    const waits: number[] = [];
    let n = 0;
    const g = new GeckoTerminal(WBNB, {
      pages: 5,
      spacingMs: 0,
      backoffMs: 65_000,
      sleep: async (ms) => void waits.push(ms),
      fetch: (async () => (++n === 1 ? resp(200, fixture) : resp(429, { status: { error_code: 429 } }))) as unknown as typeof fetch,
    });
    expect(await g.candidates()).toHaveLength(3);
    expect(n).toBe(2);
    expect(g.limited).toBe(1);
    expect(waits).toContain(65_000);
  });

  it('other HTTP errors throw', async () => {
    const g = new GeckoTerminal(WBNB, { spacingMs: 0, sleep: async () => {}, fetch: (async () => resp(500, {})) as unknown as typeof fetch });
    await expect(g.candidates()).rejects.toThrow(/HTTP 500/);
  });
});
