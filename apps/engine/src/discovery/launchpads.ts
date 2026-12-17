import type { Address, LaunchEvent } from '@lh/shared';
import { decodeEventLog } from 'viem';
import { ev, topic } from './abis';
import { BoundedMap, BoundedSet, NONE, type DiscoverySource, type RawLog, type SourceResult } from './types';

type PendingLaunch = Omit<LaunchEvent, 'chainId' | 'detectedAt'>;

export type FlapLateResolver = {
  /** Reads a V2/V3-style pool's token0/token1. */
  readPair: (pool: Address) => Promise<[Address, Address]>;
  /** Emits a launch that needed an async read (goes through the same gates). */
  emit: (e: PendingLaunch, log: RawLog) => void;
  onError: (e: Error) => void;
};

/** Turns a pool launch (v2/v3/infinity) of a launchpad token into that launchpad's graduation event. */
export interface Labeler {
  relabel(e: LaunchEvent): LaunchEvent | undefined;
}

const POOL_SOURCES = new Set(['v2', 'v3', 'infinity-cl', 'infinity-bin']);

/**
 * four.meme. Tokens are remembered from TokenCreate (verified on-chain 2026-12-05); a later
 * pool launch of one of them is relabelled `fourmeme-grad`, wherever it migrated to.
 * Tokens created before the engine started are caught by the vanity suffix (…ffff now,
 * …4444 earlier) and marked unconfirmed.
 * TradeStop / LiquidityAdded are decoded per the official ABI but were NOT seen on-chain in
 * a 12.5 h window, so they're only counted.
 */
export class FourMemeSource implements DiscoverySource, Labeler {
  readonly name = 'fourmeme-grad' as const;
  readonly topics = [topic.fmTokenCreate, topic.fmTradeStop, topic.fmLiquidityAdded] as const;
  private readonly tokens = new BoundedSet<string>(500_000);
  private readonly manager: string;
  created = 0;
  tradeStops = 0;
  liquidityAdds = 0;

  constructor(manager: Address, private readonly suffixes: readonly string[] = ['ffff', '4444']) {
    this.manager = manager.toLowerCase();
  }

  onLog(log: RawLog): SourceResult {
    if (log.address.toLowerCase() !== this.manager) return NONE;
    const t0 = log.topics[0];
    if (t0 === topic.fmTokenCreate) {
      const { args } = decodeEventLog({ abi: [ev.fmTokenCreate], data: log.data, topics: log.topics as [] });
      this.tokens.add(args.token.toLowerCase());
      this.created++;
    } else if (t0 === topic.fmTradeStop) this.tradeStops++;
    else if (t0 === topic.fmLiquidityAdded) this.liquidityAdds++;
    return NONE;
  }

  relabel(e: LaunchEvent): LaunchEvent | undefined {
    if (!POOL_SOURCES.has(e.source)) return undefined;
    const t = e.token.toLowerCase();
    const known = this.tokens.has(t);
    if (!known && !this.suffixes.some((s) => t.endsWith(s))) return undefined;
    return { ...e, source: 'fourmeme-grad', notes: [...(e.notes ?? []), `via=${e.source}`, ...(known ? [] : ['fourmeme-suffix-unconfirmed'])] };
  }
}

/**
 * Flap Portal. TokenCreated / TokenQuoteSet / LaunchedToDEX verified on-chain 2026-12-05.
 * LaunchedToDEX fires `flap-grad` directly; known Flap tokens' pool launches are relabelled too
 * (the DEX pool's own Mint is logged before LaunchedToDEX in the same tx).
 */
export class FlapSource implements DiscoverySource, Labeler {
  readonly name = 'flap-grad' as const;
  readonly topics = [topic.flTokenCreated, topic.flTokenQuoteSet, topic.flLaunchedToDEX] as const;
  private readonly tokens = new BoundedSet<string>(500_000);
  private readonly quotes = new BoundedMap<string, Address>(500_000);
  private readonly portal: string;
  created = 0;

  lateResolved = 0;

  constructor(
    portal: Address,
    private readonly wbnb: Address,
    private readonly late?: FlapLateResolver,
  ) {
    this.portal = portal.toLowerCase();
  }

  onLog(log: RawLog): SourceResult {
    if (log.address.toLowerCase() !== this.portal) return NONE;
    const t0 = log.topics[0];
    if (t0 === topic.flTokenCreated) {
      const { args } = decodeEventLog({ abi: [ev.flTokenCreated], data: log.data, topics: log.topics as [] });
      this.tokens.add(args.token.toLowerCase());
      this.created++;
      return NONE;
    }
    if (t0 === topic.flTokenQuoteSet) {
      const { args } = decodeEventLog({ abi: [ev.flTokenQuoteSet], data: log.data, topics: log.topics as [] });
      this.quotes.set(args.token.toLowerCase(), args.quoteToken);
      return NONE;
    }
    if (t0 === topic.flLaunchedToDEX) {
      const { args } = decodeEventLog({ abi: [ev.flLaunchedToDEX], data: log.data, topics: log.topics as [] });
      const event: PendingLaunch = {
        id: '',
        source: 'flap-grad',
        token: args.token,
        quote: this.wbnb,
        pool: args.pool,
        liquidityQuote: args.eth,
        notes: [`tokensToPool=${args.amount}`],
        ...(log.blockNumber ? { block: BigInt(log.blockNumber) } : {}),
        ...(log.transactionHash ? { txHash: log.transactionHash } : {}),
      };
      const q = this.quotes.get(args.token.toLowerCase());
      if (q !== undefined) {
        // Native BNB is quoteToken address(0) on Flap.
        event.quote = /^0x0{40}$/i.test(q) ? this.wbnb : q;
        return { kind: 'launch', event };
      }
      // Token created before we started: TokenQuoteSet unseen. Flap tokens can be quoted in
      // BTCB, USDT etc., so never assume WBNB: read the pool's pair off the hot path.
      if (this.late) {
        const token = args.token.toLowerCase();
        this.late
          .readPair(args.pool)
          .then(([t0, t1]) => {
            const other = t0.toLowerCase() === token ? t1 : t1.toLowerCase() === token ? t0 : undefined;
            if (!other) throw new Error(`flap pool ${args.pool} does not hold token ${args.token}`);
            this.lateResolved++;
            this.late!.emit({ ...event, quote: other, notes: [...(event.notes ?? []), 'quote-read-from-pool'] }, log);
          })
          .catch((e: Error) => this.late!.onError(e));
      }
      return NONE;
    }
    return NONE;
  }

  relabel(e: LaunchEvent): LaunchEvent | undefined {
    if (!POOL_SOURCES.has(e.source) || !this.tokens.has(e.token.toLowerCase())) return undefined;
    return { ...e, source: 'flap-grad', notes: [...(e.notes ?? []), `via=${e.source}`] };
  }
}
