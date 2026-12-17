import type { Address } from '@lh/shared';

export type QuoteKind = 'bnb' | 'usd';

/**
 * Which side of a pair is the quote (WBNB / USDT / USD1), lowercase-keyed.
 * Exotic quotes are skipped (spec §7.1 quote filter).
 */
export class Quotes {
  private readonly kinds = new Map<string, QuoteKind>();
  /** BNB price in USD (1e18-scaled is overkill here; float is fine for a gate). */
  bnbUsd = 0;

  constructor(entries: { address: Address | null; kind: QuoteKind }[]) {
    for (const e of entries) if (e.address) this.kinds.set(e.address.toLowerCase(), e.kind);
  }

  kind(addr: string): QuoteKind | undefined {
    return this.kinds.get(addr.toLowerCase());
  }

  /** Returns [token, quote, quoteIsToken0] or undefined if neither / both are quotes. */
  split(token0: Address, token1: Address): { token: Address; quote: Address; quoteIs0: boolean } | undefined {
    const q0 = this.kind(token0);
    const q1 = this.kind(token1);
    if (q0 && !q1) return { token: token1, quote: token0, quoteIs0: true };
    if (q1 && !q0) return { token: token0, quote: token1, quoteIs0: false };
    return undefined;
  }

  /** Quote amount (18-decimals raw; WBNB/USDT/USD1 on BSC are all 18) in BNB-equivalent units. */
  toBnb(quote: Address, amount: bigint): number | undefined {
    const k = this.kind(quote);
    const units = Number(amount) / 1e18;
    if (k === 'bnb') return units;
    if (k === 'usd') return this.bnbUsd > 0 ? units / this.bnbUsd : undefined;
    return undefined;
  }
}
