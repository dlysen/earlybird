/**
 * Source verification (BscScan, via the Etherscan v2 API, chainid 56). An unverified contract is a red
 * flag ("red-flag:unverified"): 2026-12-06, 159 of 160 tokens shadow-lp-fast traded were verified
 * (launchpad and template tokens are verified at deploy), and the one that was not, NEDU, was a sell-lock
 * honeypot with custom code. Treated like every red flag: refuses the real book, shadow lanes follow
 * RED_FLAGS_SHADOW.
 *
 * Cached per token; a verified answer is final, an unverified one is re-asked after `recheckMs` (a dev
 * may verify a minute later). Unknown (no key, timeout, API error, rate limit) never blocks.
 */
import type { Address } from '@lh/shared';

export type Verified = 'verified' | 'unverified' | 'unknown';

export class VerificationCheck {
  private readonly cache = new Map<string, { v: Verified; at: number }>();
  private readonly inflight = new Map<string, Promise<Verified>>();
  requests = 0;
  errors = 0;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly chainId: number,
    private readonly opts: { timeoutMs?: number; recheckMs?: number; fetch?: typeof fetch } = {},
  ) {}

  get enabled(): boolean {
    return !!this.apiKey;
  }

  async check(token: Address, now = Date.now()): Promise<Verified> {
    if (!this.apiKey) return 'unknown';
    const k = token.toLowerCase();
    const c = this.cache.get(k);
    if (c && (c.v === 'verified' || (c.v === 'unverified' && now - c.at < (this.opts.recheckMs ?? 60_000)))) return c.v;
    const running = this.inflight.get(k);
    if (running) return running;
    const p = this.ask(k).then((v) => {
      if (v !== 'unknown') {
        this.cache.set(k, { v, at: now });
        if (this.cache.size > 20_000) this.cache.delete(this.cache.keys().next().value!);
      }
      return v;
    });
    this.inflight.set(k, p);
    return p.finally(() => this.inflight.delete(k));
  }

  private async ask(token: string): Promise<Verified> {
    this.requests++;
    const url = `https://api.etherscan.io/v2/api?chainid=${this.chainId}&module=contract&action=getsourcecode&address=${token}&apikey=${this.apiKey}`;
    try {
      const r = await (this.opts.fetch ?? fetch)(url, { signal: AbortSignal.timeout(this.opts.timeoutMs ?? 2500) });
      const j = (await r.json()) as { status?: string; result?: { SourceCode?: string }[] | string };
      if (j.status !== '1' || !Array.isArray(j.result) || !j.result[0]) throw new Error('api');
      return j.result[0].SourceCode ? 'verified' : 'unverified';
    } catch {
      this.errors++;
      return 'unknown';
    }
  }
}
