import type { Address } from '@lh/shared';
import { decodeEventLog } from 'viem';
import { ev, topic } from './abis';
import type { Quotes } from './quotes';
import { BoundedMap, NONE, type DiscoverySource, type RawLog, type SourceResult } from './types';

type PendingPair = { token: Address; quote: Address; quoteIs0: boolean; block: bigint };

/**
 * PancakeSwap V2. PairCreated alone is NOT a trigger (spec §6): we remember new pairs
 * with a WBNB/USDT/USD1 side, and fire on that pair's first Mint (liquidity added).
 * Mint's amounts on a fresh pair equal its reserves, so no extra read is needed.
 */
export class V2Source implements DiscoverySource {
  readonly name = 'v2' as const;
  readonly topics = [topic.v2PairCreated, topic.v2Mint] as const;
  private readonly pending = new BoundedMap<string, PendingPair>(50_000);
  private readonly factory: string;

  constructor(
    factory: Address,
    private readonly quotes: Quotes,
    /** Called when a token gets a pool with a known quote (feeds the trading-enabled scanner). */
    private readonly onPool?: (token: Address, pool: Address, quote: Address) => void,
  ) {
    this.factory = factory.toLowerCase();
  }

  get tracking(): number {
    return this.pending.size;
  }

  onLog(log: RawLog): SourceResult {
    const t0 = log.topics[0];
    if (t0 === topic.v2PairCreated) {
      if (log.address.toLowerCase() !== this.factory) return NONE; // other V2 forks share the topic
      const { args } = decodeEventLog({ abi: [ev.v2PairCreated], data: log.data, topics: log.topics as [] });
      const side = this.quotes.split(args.token0, args.token1);
      if (!side) return NONE;
      this.pending.set(args.pair.toLowerCase(), { ...side, block: BigInt(log.blockNumber ?? '0x0') });
      this.onPool?.(side.token, args.pair, side.quote);
      return NONE;
    }
    if (t0 === topic.v2Mint) {
      const key = log.address.toLowerCase();
      const p = this.pending.get(key);
      if (!p) return NONE; // a Mint on an old pair, or a fork's pair
      this.pending.delete(key); // first Mint only
      const { args } = decodeEventLog({ abi: [ev.v2Mint], data: log.data, topics: log.topics as [] });
      return {
        kind: 'launch',
        event: {
          id: '',
          source: 'v2',
          token: p.token,
          quote: p.quote,
          pool: log.address,
          liquidityQuote: p.quoteIs0 ? args.amount0 : args.amount1,
          ...(log.blockNumber ? { block: BigInt(log.blockNumber) } : {}),
          ...(log.transactionHash ? { txHash: log.transactionHash } : {}),
        },
      };
    }
    return NONE;
  }
}
