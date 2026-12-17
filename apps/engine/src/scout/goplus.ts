/**
 * GoPlus token security API (free, no key; api.gopluslabs.io), used by Scout for holder concentration
 * when GeckoTerminal has no top-10 breakdown yet (it answers `top_10 0.0 / rest 100.0`) or no data at all.
 *
 * GoPlus lists the token's top 10 holders with their share, marking locked addresses (burn / LP lockers)
 * and DEX pools by tag. Percentages are fractions (0.15 = 15%). Calls are spaced ≥ 3 s and each token is
 * read at most once per 3 h. Responses are validated and treated as untrusted data.
 */
import { z } from '@lh/shared';

const BASE = 'https://api.gopluslabs.io/api/v1/token_security/56';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const numish = z.coerce.number().finite();
const BURN = new Set(['0x000000000000000000000000000000000000dead', '0x0000000000000000000000000000000000000000']);

const Holder = z
  .object({
    address: z.string(),
    percent: numish,
    is_contract: z.coerce.number().optional(),
    is_locked: z.coerce.number().optional(),
    tag: z.string().nullable().optional(),
  })
  .passthrough();

const Result = z
  .object({
    holder_count: numish.nullable().optional(),
    holders: z.array(z.unknown()).nullable().optional(),
    creator_address: z.string().nullable().optional(),
    creator_percent: numish.nullable().optional(),
    owner_address: z.string().nullable().optional(),
    owner_percent: numish.nullable().optional(),
  })
  .passthrough();

export type GoPlusHolder = { address: string; pct: number; contract: boolean; locked: boolean; tag: string };
/** Holder data as GoPlus reports it (shares in %, 0–100). */
export type GoPlusHolders = { holders: number | null; top: GoPlusHolder[]; creatorPct: number | null; ownerPct: number | null; ownerAddress: string | null };

export function parseGoPlus(json: unknown, token: string): GoPlusHolders | null {
  const res = (json as { code?: unknown; result?: Record<string, unknown> } | null)?.result;
  if (!res || typeof res !== 'object') return null;
  const raw = res[token.toLowerCase()] ?? Object.values(res)[0];
  const r = Result.safeParse(raw);
  if (!r.success) return null;
  const top: GoPlusHolder[] = [];
  for (const h of r.data.holders ?? []) {
    const p = Holder.safeParse(h);
    if (!p.success || !ADDR.test(p.data.address) || !(p.data.percent >= 0 && p.data.percent <= 1)) continue;
    top.push({ address: p.data.address.toLowerCase(), pct: p.data.percent * 100, contract: p.data.is_contract === 1, locked: p.data.is_locked === 1, tag: p.data.tag ?? '' });
  }
  const pctOf = (v: number | null | undefined) => (v === null || v === undefined || !(v >= 0 && v <= 1) ? null : v * 100);
  const n = r.data.holder_count;
  return {
    holders: n !== null && n !== undefined && n > 0 ? Math.round(n) : null,
    top: top.sort((a, b) => b.pct - a.pct),
    creatorPct: pctOf(r.data.creator_percent),
    ownerPct: pctOf(r.data.owner_percent),
    ownerAddress: r.data.owner_address && ADDR.test(r.data.owner_address) ? r.data.owner_address.toLowerCase() : null,
  };
}

/**
 * The top-10 share our standard means: GoPlus's top holders without the pool, burn addresses, locked
 * addresses (LP lockers), DEX-tagged contracts and the token itself. When that leaves fewer than 10, each
 * missing place counts as the smallest share listed (an upper bound: the real top 10 can't be higher).
 * Null = GoPlus listed no holders.
 */
export function goplusTop10Pct(g: GoPlusHolders, x: { token: string; pool: string }): number | null {
  if (!g.top.length) return null;
  const skip = (h: GoPlusHolder) =>
    h.address === x.pool.toLowerCase() || h.address === x.token.toLowerCase() || BURN.has(h.address) || h.locked || (h.contract && /pancake|swap|pool|v2|v3/i.test(h.tag));
  const kept = g.top.filter((h) => !skip(h)).slice(0, 10);
  const smallest = g.top[g.top.length - 1]!.pct;
  return kept.reduce((s, h) => s + h.pct, 0) + Math.max(0, 10 - kept.length) * smallest;
}

/** Insider share: the creator's, and the owner's unless ownership sits with a burn address (then it is the burn). */
export function goplusInsiderPct(g: GoPlusHolders): number {
  const owner = g.ownerAddress && !BURN.has(g.ownerAddress) ? (g.ownerPct ?? 0) : 0;
  return Math.max(g.creatorPct ?? 0, owner);
}

export class GoPlus {
  private last = 0;
  private readonly cache = new Map<string, { at: number; v: GoPlusHolders | null }>();
  requests = 0;
  errors = 0;

  constructor(private readonly opts: { spacingMs?: number; timeoutMs?: number; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}) {}

  private sleep = (ms: number) => (this.opts.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);

  /** Holder data for a BSC token (cached 3 h). Null = GoPlus has none; HTTP / API errors throw. */
  async holders(token: string): Promise<GoPlusHolders | null> {
    const t = token.toLowerCase();
    if (!ADDR.test(t)) return null;
    const c = this.cache.get(t);
    if (c && Date.now() - c.at < 3 * 3_600_000) return c.v;
    const wait = this.last + (this.opts.spacingMs ?? 3_000) - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.last = Date.now();
    this.requests++;
    try {
      const r = await (this.opts.fetch ?? fetch)(`${BASE}?contract_addresses=${t}`, {
        headers: { accept: 'application/json', 'user-agent': 'scout-client/1.0' },
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
      if (!r.ok) throw new Error(`goplus: HTTP ${r.status}`);
      const json = (await r.json()) as { code?: number; message?: string };
      if (json.code !== 1) throw new Error(`goplus: ${String(json.message ?? json.code).slice(0, 80)}`);
      const v = parseGoPlus(json, t);
      this.cache.set(t, { at: Date.now(), v });
      return v;
    } catch (e) {
      this.errors++;
      throw e;
    }
  }
}
