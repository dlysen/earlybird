import type { Hex, LaunchEvent, LaunchSource } from '@lh/shared';
import type { Labeler } from './launchpads';
import type { Quotes } from './quotes';
import { BoundedSet, logId, type DiscoverySource, type RawLog } from './types';

export type SkipReason = 'dup' | 'exotic-quote' | 'min-liquidity' | 'unpriced' | 'removed' | 'decode-error';

export type DiscoveryOptions = {
  chainId: number;
  sources: DiscoverySource[];
  quotes: Quotes;
  /** Spec §7.1 min liquidity gate, in BNB-equivalent. */
  minLiquidityBnb: number;
  /** Launchpad labelers: a pool launch of a launchpad token becomes its graduation event. */
  labelers?: Labeler[];
  onLaunch: (e: LaunchEvent) => void;
  onSkip?: (reason: SkipReason, e: Partial<LaunchEvent> | undefined, err?: Error) => void;
};

/** Same token from two sources of one class is one launch: first liquid pool wins (spec §7.1 dedup). */
function dedupClass(s: LaunchSource): string {
  return s === 'trading-enabled' ? 'trade' : 'liq';
}

/** Sources whose liquidity is fixed by the launchpad, so the min-liquidity gate doesn't apply. */
const GATE_EXEMPT = new Set<LaunchSource>(['fourmeme-grad', 'flap-grad']);

export class Discovery {
  private readonly byTopic = new Map<string, DiscoverySource[]>();
  private readonly seen = new BoundedSet<string>(200_000);
  readonly skips: Record<SkipReason, number> = {
    dup: 0,
    'exotic-quote': 0,
    'min-liquidity': 0,
    unpriced: 0,
    removed: 0,
    'decode-error': 0,
  };
  readonly launches: Partial<Record<LaunchSource, number>> = {};
  logs = 0;

  constructor(private readonly o: DiscoveryOptions) {
    for (const s of o.sources)
      for (const t of s.topics) {
        const list = this.byTopic.get(t) ?? [];
        list.push(s);
        this.byTopic.set(t, list);
      }
  }

  /** Union of topic0s for one `eth_subscribe('logs', { topics: [[...]] })`. */
  get topics(): Hex[] {
    return [...this.byTopic.keys()] as Hex[];
  }

  ingest(log: RawLog, detectedAt: bigint = process.hrtime.bigint()): LaunchEvent | undefined {
    this.logs++;
    if (log.removed) {
      this.skips.removed++;
      return undefined;
    }
    const sources = this.byTopic.get(log.topics[0] ?? '');
    if (!sources) return undefined;
    for (const s of sources) {
      let r;
      try {
        r = s.onLog(log);
      } catch (e) {
        this.skips['decode-error']++;
        this.o.onSkip?.('decode-error', { source: s.name }, e as Error);
        continue;
      }
      if (r.kind !== 'launch') continue;
      const e: LaunchEvent = { ...r.event, chainId: this.o.chainId, detectedAt, id: logId(this.o.chainId, s.name, log) };
      return this.accept(e);
    }
    return undefined;
  }

  /** Gates + dedup + emit. Public so non-log sources (block scanner) share the same rules. */
  accept(e: LaunchEvent): LaunchEvent | undefined {
    for (const l of this.o.labelers ?? []) {
      const r = l.relabel(e);
      if (r) {
        e = r;
        break;
      }
    }
    if (this.o.quotes.kind(e.quote) === undefined) {
      // Spec 7.1 quote filter: only WBNB / USDT / USD1 (+ native BNB on Infinity).
      this.skips['exotic-quote']++;
      this.o.onSkip?.('exotic-quote', e);
      return undefined;
    }
    const key = `${dedupClass(e.source)}:${e.token.toLowerCase()}`;
    if (this.seen.has(key)) {
      this.skips.dup++;
      this.o.onSkip?.('dup', e);
      return undefined;
    }
    // Confirmed graduations skip the gate (the launchpad sets the liquidity). A suffix-only guess does not:
    // the 1-hour run saw three of them at 0.04–0.22 BNB, far below a real ~18–24 BNB graduation.
    const unconfirmed = e.notes?.some((n) => n.endsWith('-unconfirmed')) ?? false;
    const exempt = (GATE_EXEMPT.has(e.source) && !unconfirmed) || e.notes?.includes('single-sided');
    if (!exempt) {
      const bnb = this.o.quotes.toBnb(e.quote, e.liquidityQuote ?? 0n);
      if (bnb === undefined) {
        this.skips.unpriced++;
        this.o.onSkip?.('unpriced', e);
        return undefined;
      }
      if (bnb < this.o.minLiquidityBnb) {
        this.skips['min-liquidity']++;
        this.o.onSkip?.('min-liquidity', e);
        return undefined;
      }
    }
    this.seen.add(key);
    this.launches[e.source] = (this.launches[e.source] ?? 0) + 1;
    this.o.onLaunch(e);
    return e;
  }
}
