/**
 * GeckoTerminal public API (free, no key; api.geckoterminal.com/api/v2), used by Scout to find BSC
 * tokens: PancakeSwap V2 pools sorted by 24 h volume, keeping pools with WBNB on one side (the only
 * route the executor buys). DexScreener's own lists are almost all Solana, so this is Scout's main
 * outside source; DexScreener still supplies the pair data and links for every token.
 *
 * The free tier allows only a few calls a minute: calls are spaced ≥ 10 s (a 10-page run takes ~100 s), a 429 waits 65 s and
 * stops the run (the next refresh tries again). Responses are validated and treated as untrusted.
 */
import { parseOhlcv, windowStart, z, type Ohlc } from '@lh/shared';

const BASE = 'https://api.geckoterminal.com/api/v2';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const numish = z.coerce.number().finite();

const Pool = z
  .object({
    attributes: z
      .object({
        address: z.string(),
        pool_created_at: z.string().nullable().optional(),
        reserve_in_usd: numish.nullable().optional(),
        volume_usd: z.object({ h24: numish.nullable().optional() }).partial().nullable().optional(),
      })
      .passthrough(),
    relationships: z
      .object({
        base_token: z.object({ data: z.object({ id: z.string() }) }),
        quote_token: z.object({ data: z.object({ id: z.string() }) }),
        dex: z.object({ data: z.object({ id: z.string() }) }),
      })
      .passthrough(),
  })
  .passthrough();

export type GeckoPool = { pool: string; token: string; dex: string; createdAt: number | null; liqUsd: number | null; vol24Usd: number | null };

/** `bsc_0xabc…` → `0xabc…` (lowercase), or null. */
const addrOf = (id: string): string | null => {
  const a = id.startsWith('bsc_') ? id.slice(4) : '';
  return ADDR.test(a) ? a.toLowerCase() : null;
};

/** PancakeSwap V2 pools with WBNB on one side → the other token. Everything else is dropped. */
export function parseGeckoPools(json: unknown, wbnb: string): GeckoPool[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const w = wbnb.toLowerCase();
  const out: GeckoPool[] = [];
  for (const raw of data) {
    const p = Pool.safeParse(raw);
    if (!p.success) continue;
    const r = p.data.relationships;
    const a = p.data.attributes;
    if (r.dex.data.id !== 'pancakeswap_v2' || !ADDR.test(a.address)) continue;
    const base = addrOf(r.base_token.data.id);
    const quote = addrOf(r.quote_token.data.id);
    if (!base || !quote) continue;
    const token = base === w ? quote : quote === w ? base : null;
    if (!token || token === w) continue;
    const created = a.pool_created_at ? Date.parse(a.pool_created_at) : NaN;
    out.push({
      pool: a.address.toLowerCase(),
      token,
      dex: r.dex.data.id,
      createdAt: Number.isFinite(created) ? created : null,
      liqUsd: a.reserve_in_usd ?? null,
      vol24Usd: a.volume_usd?.h24 ?? null,
    });
  }
  return out;
}

const TokenInfo = z
  .object({
    data: z.object({
      attributes: z
        .object({
          holders: z
            .object({
              count: numish.nullable().optional(),
              distribution_percentage: z.object({ top_10: numish.nullable().optional() }).partial().nullable().optional(),
              last_updated: z.string().nullable().optional(),
            })
            .partial()
            .nullable()
            .optional(),
          developer_holding_percentage: numish.nullable().optional(),
        })
        .passthrough(),
    }),
  })
  .passthrough();

/** Holder data from GeckoTerminal's token info (counts every holder; top-10 includes pool / burn wallets). */
export type GeckoHolders = { holders: number; top10Pct: number | null; devPct: number | null; updatedAt: number | null };

export function parseGeckoHolders(json: unknown): GeckoHolders | null {
  const r = TokenInfo.safeParse(json);
  if (!r.success) return null;
  const a = r.data.data.attributes;
  const n = a.holders?.count;
  if (n === null || n === undefined || !(n > 0)) return null;
  const top = a.holders?.distribution_percentage?.top_10 ?? null;
  const at = a.holders?.last_updated ? Date.parse(a.holders.last_updated) : NaN;
  return {
    holders: Math.round(n),
    // GT answers top_10 0.0 / rest 100.0 when it has no breakdown yet: a real token's top 10 never hold 0%
    top10Pct: top !== null && top > 0 && top <= 100 ? top : null,
    devPct: a.developer_holding_percentage ?? null,
    updatedAt: Number.isFinite(at) ? at : null,
  };
}

export class GeckoTerminal {
  private readonly holderCache = new Map<string, { at: number; v: GeckoHolders | null }>();
  private readonly candleCache = new Map<string, { at: number; win: number; v: Ohlc[] }>();
  private last = 0;
  requests = 0;
  errors = 0;
  limited = 0;

  constructor(
    private readonly wbnb: string,
    private readonly opts: { pages?: number; spacingMs?: number; timeoutMs?: number; backoffMs?: number; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
  ) {}

  private sleep = (ms: number) => (this.opts.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);

  private async get(path: string): Promise<unknown> {
    const wait = this.last + (this.opts.spacingMs ?? 10_000) - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.last = Date.now();
    this.requests++;
    const r = await (this.opts.fetch ?? fetch)(`${BASE}${path}`, {
      headers: { accept: 'application/json;version=20230203', 'user-agent': 'scout-client/1.0' },
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    if (r.status === 429) {
      this.limited++;
      throw new RateLimited();
    }
    if (!r.ok) throw new Error(`geckoterminal ${path.split('?')[0]}: HTTP ${r.status}`);
    return r.json();
  }

  /**
   * Holder count and top-10 share of a BSC token (GeckoTerminal refreshes these about daily, so one read
   * per token per 3 h). Null = GeckoTerminal has no holder data for it. A rate limit or HTTP error throws.
   */
  async holders(token: string): Promise<GeckoHolders | null> {
    const t = token.toLowerCase();
    if (!ADDR.test(t)) return null;
    const c = this.holderCache.get(t);
    if (c && Date.now() - c.at < 3 * 3_600_000) return c.v;
    try {
      const v = parseGeckoHolders(await this.get(`/networks/bsc/tokens/${t}/info`));
      this.holderCache.set(t, { at: Date.now(), v });
      return v;
    } catch (e) {
      this.errors++;
      throw e;
    }
  }

  /**
   * 4 h candles of a pool, priced in `token` (newest first, the forming one included). One read per pool per
   * 4 h window for a closed-candle check; `fresh` (forming-candle check) re-reads after 10 min. Errors throw.
   */
  async candles4h(pool: string, token: string, fresh = false): Promise<Ohlc[]> {
    const p = pool.toLowerCase();
    const t = token.toLowerCase();
    if (!ADDR.test(p) || !ADDR.test(t)) return [];
    const now = Date.now();
    const c = this.candleCache.get(p);
    // a window's closed candle can land a minute or two late: re-read early in a new window
    if (c && c.win === windowStart(now) && (fresh ? now - c.at < 10 * 60_000 : c.at - c.win > 5 * 60_000 || now - c.at < 2 * 60_000)) return c.v;
    try {
      const v = parseOhlcv(await this.get(`/networks/bsc/pools/${p}/ohlcv/hour?aggregate=4&limit=3&currency=usd&token=${t}`));
      this.candleCache.set(p, { at: now, win: windowStart(now), v });
      if (this.candleCache.size > 2_000) this.candleCache.delete(this.candleCache.keys().next().value!);
      return v;
    } catch (e) {
      this.errors++;
      throw e;
    }
  }

  /**
   * Tokens of the busiest PancakeSwap V2 / WBNB pools (deduped by token, busiest pool kept).
   * A rate limit ends the run early with what was read so far.
   */
  async candidates(): Promise<GeckoPool[]> {
    const seen = new Map<string, GeckoPool>();
    for (let page = 1; page <= (this.opts.pages ?? 10); page++) {
      let json: unknown;
      try {
        json = await this.get(`/networks/bsc/dexes/pancakeswap_v2/pools?sort=h24_volume_usd_desc&page=${page}`);
      } catch (e) {
        if (e instanceof RateLimited) {
          await this.sleep(this.opts.backoffMs ?? 65_000);
          break;
        }
        this.errors++;
        throw e;
      }
      const pools = parseGeckoPools(json, this.wbnb);
      for (const p of pools) if (!seen.has(p.token)) seen.set(p.token, p);
      if (!Array.isArray((json as { data?: unknown[] }).data) || !(json as { data: unknown[] }).data.length) break;
    }
    return [...seen.values()];
  }
}

class RateLimited extends Error {
  constructor() {
    super('geckoterminal rate limit');
  }
}
