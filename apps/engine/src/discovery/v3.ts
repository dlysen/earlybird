import type { Address } from '@lh/shared';
import { decodeEventLog } from 'viem';
import { ev, topic } from './abis';
import type { Quotes } from './quotes';
import { BoundedMap, NONE, type DiscoverySource, type RawLog, type SourceResult } from './types';

type PendingPool = { token: Address; quote: Address; quoteIs0: boolean; fee: number; initialized: boolean };

/**
 * PancakeSwap V3: PoolCreated (factory) → Initialize (priced) → first Mint (liquid) fires.
 * liquidityQuote = quote-side amount of that first Mint.
 */
export class V3Source implements DiscoverySource {
  readonly name = 'v3' as const;
  readonly topics = [topic.v3PoolCreated, topic.v3Initialize, topic.v3Mint] as const;
  private readonly pending = new BoundedMap<string, PendingPool>(50_000);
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
    if (t0 === topic.v3PoolCreated) {
      if (log.address.toLowerCase() !== this.factory) return NONE;
      const { args } = decodeEventLog({ abi: [ev.v3PoolCreated], data: log.data, topics: log.topics as [] });
      const side = this.quotes.split(args.token0, args.token1);
      if (!side) return NONE;
      this.pending.set(args.pool.toLowerCase(), { ...side, fee: args.fee, initialized: false });
      this.onPool?.(side.token, args.pool, side.quote);
      return NONE;
    }
    const key = log.address.toLowerCase();
    const p = this.pending.get(key);
    if (!p) return NONE;
    if (t0 === topic.v3Initialize) {
      p.initialized = true;
      return NONE;
    }
    if (t0 === topic.v3Mint && p.initialized) {
      const { args } = decodeEventLog({ abi: [ev.v3Mint], data: log.data, topics: log.topics as [] });
      const amt = p.quoteIs0 ? args.amount0 : args.amount1;
      // Quote amount 0 = single-sided token liquidity: buyable (quote flows in), common for V3 launches.
      this.pending.delete(key);
      return {
        kind: 'launch',
        event: {
          id: '',
          source: 'v3',
          token: p.token,
          quote: p.quote,
          pool: log.address,
          liquidityQuote: amt,
          notes: amt === 0n ? [`fee=${p.fee}`, 'single-sided'] : [`fee=${p.fee}`],
          ...(log.blockNumber ? { block: BigInt(log.blockNumber) } : {}),
          ...(log.transactionHash ? { txHash: log.transactionHash } : {}),
        },
      };
    }
    return NONE;
  }
}
