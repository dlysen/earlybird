// Popular tokens market data: prices and 24 h change, candles for the chart, the Fear & Greed index and the
// trend regime. Public data only (Binance spot market data API, alternative.me), cached in memory so the
// dashboard never hits the sources more than once per TTL however many members watch.
import { POPULAR_TOKENS, popularBySymbol } from '@lh/shared/popular';
import { regimeOf, type Regime } from '@lh/shared/indicators';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

const BINANCE = 'https://data-api.binance.vision/api/v3';
const FNG = 'https://api.alternative.me/fng/';

type Entry<T> = { at: number; value: Promise<T> };
const cache = new Map<string, Entry<unknown>>();
/** One fetch per key per `ttlMs`; a failed fetch is dropped so the next call retries. */
export function cached<T>(key: string, ttlMs: number, load: () => Promise<T>, now = Date.now()): Promise<T> {
  const hit = cache.get(key) as Entry<T> | undefined;
  if (hit && now - hit.at < ttlMs) return hit.value;
  const value = load();
  cache.set(key, { at: now, value });
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });
  return value;
}
export const clearMarketCache = () => cache.clear();

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return (await r.json()) as T;
}

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
type Kline = [number, string, string, string, string, string, ...unknown[]];
const toCandles = (k: Kline[]): Candle[] => k.map((x) => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] }));

const INTERVALS = ['15m', '1h', '4h', '1d', '1w'] as const;
const candles = (pair: string, interval: string, limit: number) =>
  cached(`k:${pair}:${interval}:${limit}`, interval === '15m' ? 20_000 : 60_000, async () => toCandles(await getJson<Kline[]>(`${BINANCE}/klines?symbol=${pair}&interval=${interval}&limit=${limit}`)));

/** Daily regime per pair (260 daily candles, refreshed every 15 min). */
const regime = (pair: string) =>
  cached(`r:${pair}`, 15 * 60_000, async () => {
    const d = toCandles(await getJson<Kline[]>(`${BINANCE}/klines?symbol=${pair}&interval=1d&limit=260`));
    return regimeOf(d.map((x) => x.c));
  });

type Ticker = { symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string; highPrice: string; lowPrice: string };
const tickers = () =>
  cached('tickers', 15_000, () => getJson<Ticker[]>(`${BINANCE}/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(POPULAR_TOKENS.map((t) => t.binance)))}`));

type Fng = { data: { value: string; value_classification: string; timestamp: string }[] };
const fearGreed = () =>
  cached('fng', 15 * 60_000, async () => (await getJson<Fng>(`${FNG}?limit=30`)).data.map((d) => ({ value: Number(d.value), label: d.value_classification, at: Number(d.timestamp) * 1000 })));

export type PopularRow = {
  symbol: string; name: string; address: string; decimals: number; native: boolean;
  price: number | null; change24h: number | null; volume24h: number | null; high24h: number | null; low24h: number | null;
  regime: Regime | null;
};

export function registerMarket(app: FastifyInstance): void {
  app.get('/market/popular', async (_req, reply) => {
    const t = await tickers().catch(() => null);
    if (!t) return reply.code(502).send({ error: 'price source unavailable' });
    const by = new Map(t.map((x) => [x.symbol, x]));
    const regimes = await Promise.all(POPULAR_TOKENS.map((p) => regime(p.binance).catch(() => null)));
    const rows: PopularRow[] = POPULAR_TOKENS.map((p, i) => {
      const x = by.get(p.binance);
      return {
        symbol: p.symbol, name: p.name, address: p.address, decimals: p.decimals, native: !!p.native,
        price: x ? +x.lastPrice : null, change24h: x ? +x.priceChangePercent : null, volume24h: x ? +x.quoteVolume : null,
        high24h: x ? +x.highPrice : null, low24h: x ? +x.lowPrice : null,
        regime: regimes[i]?.regime ?? null,
      };
    });
    return { tokens: rows, at: Date.now() };
  });

  const Q = z.object({ interval: z.enum(INTERVALS).default('4h'), limit: z.coerce.number().int().min(50).max(1000).default(300) });
  app.get<{ Params: { symbol: string } }>('/market/candles/:symbol', async (req, reply) => {
    const p = popularBySymbol(req.params.symbol);
    if (!p) return reply.code(404).send({ error: 'not a popular token' });
    const q = Q.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: `interval ${INTERVALS.join('|')}, limit 50-1000` });
    const c = await candles(p.binance, q.data.interval, q.data.limit).catch(() => null);
    if (!c) return reply.code(502).send({ error: 'price source unavailable' });
    const r = await regime(p.binance).catch(() => null);
    return { symbol: p.symbol, interval: q.data.interval, candles: c, regime: r };
  });

  app.get('/market/sentiment', async () => {
    const [f, btc] = await Promise.all([fearGreed().catch(() => null), regime('BTCUSDT').catch(() => null)]);
    return { fearGreed: f ? { now: f[0] ?? null, history: f } : null, btcRegime: btc, at: Date.now() };
  });
}
