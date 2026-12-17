/**
 * DexScreener public API (free, no key; docs.dexscreener.com/api/reference), used by Scout for
 * candidates (token profiles + boosts on BSC) and market data (pairs: liquidity, 24 h volume and
 * trades, price, links). Every response is validated with zod and treated as untrusted data: text is
 * length-capped, links must be http(s), addresses must be 20-byte hex.
 *
 * Rate limits: profiles / boosts 60 req/min, tokens 300 req/min. The client spaces calls ≥ 1.2 s.
 */
import { z } from '@lh/shared';

const BASE = 'https://api.dexscreener.com';
const ADDR = /^0x[0-9a-fA-F]{40}$/;

const addr = z.string().regex(ADDR).transform((s) => s.toLowerCase());
const url = z
  .string()
  .max(300)
  .refine((s) => /^https?:\/\//i.test(s), 'not http(s)');
const txt = (n: number) => z.string().transform((s) => s.slice(0, n));
const numish = z.coerce.number().finite();

const Link = z.object({ type: txt(24).optional(), label: txt(40).optional(), url }).passthrough();

const Profile = z
  .object({
    chainId: z.string(),
    tokenAddress: z.string(),
    url: z.string().optional(),
    description: txt(400).optional().nullable(),
    links: z.array(z.unknown()).optional().nullable(),
  })
  .passthrough();

const Pair = z
  .object({
    chainId: z.string(),
    dexId: z.string(),
    url: z.string().optional(),
    pairAddress: z.string(),
    labels: z.array(z.string()).optional().nullable(),
    baseToken: z.object({ address: z.string(), name: txt(64).optional().nullable(), symbol: txt(32).optional().nullable() }),
    quoteToken: z.object({ address: z.string(), symbol: txt(32).optional().nullable() }),
    priceUsd: numish.optional().nullable(),
    txns: z.object({ h24: z.object({ buys: numish, sells: numish }).partial().optional() }).partial().optional().nullable(),
    volume: z.object({ h24: numish.optional() }).partial().optional().nullable(),
    priceChange: z.object({ h24: numish.optional() }).partial().optional().nullable(),
    liquidity: z.object({ usd: numish.optional(), quote: numish.optional() }).partial().optional().nullable(),
    fdv: numish.optional().nullable(),
    marketCap: numish.optional().nullable(),
    pairCreatedAt: numish.optional().nullable(),
    info: z
      .object({ websites: z.array(z.unknown()).optional().nullable(), socials: z.array(z.unknown()).optional().nullable() })
      .partial()
      .optional()
      .nullable(),
    boosts: z.object({ active: numish.optional() }).partial().optional().nullable(),
  })
  .passthrough();

export type Links = { websites: string[]; x: string[]; telegram: string[]; other: string[]; dexscreener: string | null };

export type DexPair = {
  pair: string;
  dexId: string;
  labels: string[];
  token: string;
  name: string | null;
  symbol: string | null;
  quote: string;
  priceUsd: number | null;
  buys24: number | null;
  sells24: number | null;
  vol24Usd: number | null;
  change24: number | null;
  liqUsd: number | null;
  mcapUsd: number | null;
  pairCreatedAt: number | null;
  boosted: boolean;
  links: Links;
};

export type DexCandidate = { token: string; profile: boolean; boost: boolean };

/** Sort DexScreener link entries into websites / X / Telegram / other (http(s) only, deduped). */
export function sortLinks(entries: unknown[], dexUrl: string | null = null): Links {
  const out: Links = { websites: [], x: [], telegram: [], other: [], dexscreener: dexUrl && /^https:\/\/dexscreener\.com\//.test(dexUrl) ? dexUrl : null };
  for (const e of entries) {
    const l = Link.safeParse(e);
    if (!l.success) continue;
    const u = l.data.url;
    const kind = (l.data.type ?? l.data.label ?? '').toLowerCase();
    const host = (() => {
      try {
        return new URL(u).hostname.toLowerCase();
      } catch {
        return '';
      }
    })();
    if (!host) continue;
    const bucket =
      kind === 'twitter' || kind === 'x' || host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')
        ? out.x
        : kind === 'telegram' || host === 't.me' || host === 'telegram.me'
          ? out.telegram
          : kind === 'website' || kind === '' || kind === 'site'
            ? out.websites
            : out.other;
    if (!bucket.includes(u)) bucket.push(u);
  }
  return out;
}

export function parsePairs(json: unknown): DexPair[] {
  const arr = Array.isArray(json) ? json : (json as { pairs?: unknown[] } | null)?.pairs;
  if (!Array.isArray(arr)) return [];
  const out: DexPair[] = [];
  for (const raw of arr) {
    const p = Pair.safeParse(raw);
    if (!p.success || p.data.chainId !== 'bsc') continue;
    const d = p.data;
    if (!ADDR.test(d.pairAddress) || !ADDR.test(d.baseToken.address) || !ADDR.test(d.quoteToken.address)) continue;
    const linkEntries = [...(d.info?.websites ?? []).map((w) => ({ type: 'website', ...(w as object) })), ...(d.info?.socials ?? [])];
    out.push({
      pair: d.pairAddress.toLowerCase(),
      dexId: d.dexId.slice(0, 32),
      labels: (d.labels ?? []).map((s) => s.slice(0, 16)),
      token: d.baseToken.address.toLowerCase(),
      name: d.baseToken.name ?? null,
      symbol: d.baseToken.symbol ?? null,
      quote: d.quoteToken.address.toLowerCase(),
      priceUsd: d.priceUsd ?? null,
      buys24: d.txns?.h24?.buys ?? null,
      sells24: d.txns?.h24?.sells ?? null,
      vol24Usd: d.volume?.h24 ?? null,
      change24: d.priceChange?.h24 ?? null,
      liqUsd: d.liquidity?.usd ?? null,
      mcapUsd: d.marketCap ?? d.fdv ?? null,
      pairCreatedAt: d.pairCreatedAt ?? null,
      boosted: (d.boosts?.active ?? 0) > 0,
      links: sortLinks(linkEntries, d.url ?? null),
    });
  }
  return out;
}

/** BSC tokens from the profile / boost lists (deduped). */
export function parseCandidates(profiles: unknown, boosts: unknown[]): DexCandidate[] {
  const m = new Map<string, DexCandidate>();
  const add = (list: unknown, kind: 'profile' | 'boost') => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const p = Profile.safeParse(raw);
      if (!p.success || p.data.chainId !== 'bsc') continue;
      const t = addr.safeParse(p.data.tokenAddress);
      if (!t.success) continue;
      const c = m.get(t.data) ?? { token: t.data, profile: false, boost: false };
      c[kind] = true;
      m.set(t.data, c);
    }
  };
  add(profiles, 'profile');
  for (const b of boosts) add(b, 'boost');
  return [...m.values()];
}

/** Pick the PancakeSwap pair quoted in WBNB with the most liquidity (the only route the executor buys). */
export function bestWbnbPair(pairs: DexPair[], token: string, wbnb: string): DexPair | null {
  const w = wbnb.toLowerCase();
  const t = token.toLowerCase();
  return (
    pairs
      .filter((p) => p.token === t && p.quote === w && p.dexId === 'pancakeswap' && !p.labels.some((l) => /v3|v4|infinity/i.test(l)))
      .sort((a, b) => (b.liqUsd ?? 0) - (a.liqUsd ?? 0))[0] ?? null
  );
}

export class DexScreener {
  private last = 0;
  requests = 0;
  errors = 0;

  constructor(private readonly spacingMs = 1_200, private readonly timeoutMs = 10_000) {}

  private async get(path: string): Promise<unknown> {
    const wait = this.last + this.spacingMs - Date.now();
    this.last = Math.max(Date.now(), this.last + this.spacingMs);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.requests++;
    try {
      const r = await fetch(`${BASE}${path}`, { headers: { accept: 'application/json', 'user-agent': 'scout-client/1.0' }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const len = Number(r.headers.get('content-length') ?? 0);
      if (len > 5_000_000) throw new Error('response too large');
      return await r.json();
    } catch (e) {
      this.errors++;
      throw new Error(`dexscreener ${path.split('?')[0]}: ${(e as Error).message}`);
    }
  }

  async candidates(): Promise<DexCandidate[]> {
    const [profiles, latest, top] = await Promise.all([
      this.get('/token-profiles/latest/v1').catch(() => []),
      this.get('/token-boosts/latest/v1').catch(() => []),
      this.get('/token-boosts/top/v1').catch(() => []),
    ]);
    return parseCandidates(profiles, [latest, top]);
  }

  /** Pairs of up to 30 tokens per request. */
  async pairs(tokens: string[]): Promise<DexPair[]> {
    const out: DexPair[] = [];
    for (let i = 0; i < tokens.length; i += 30) {
      const chunk = tokens.slice(i, i + 30).filter((t) => ADDR.test(t));
      if (!chunk.length) continue;
      out.push(...parsePairs(await this.get(`/tokens/v1/bsc/${chunk.join(',')}`)));
    }
    return out;
  }
}

/** Is the website up? One GET over https, no redirects to non-http(s), 8 s timeout. Never follows instructions in it. */
export async function siteUp(u: string): Promise<boolean> {
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'https:') return false;
    // never probe private / local addresses (a link is untrusted input)
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i.test(parsed.hostname)) return false;
    const r = await fetch(parsed.toString(), { method: 'GET', redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (scout link check)' }, signal: AbortSignal.timeout(8_000) });
    void r.body?.cancel().catch(() => {});
    return r.status >= 200 && r.status < 400;
  } catch {
    return false;
  }
}
