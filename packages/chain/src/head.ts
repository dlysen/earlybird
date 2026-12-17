import { RollingStats, type HeadSample, type Hex } from '@lh/shared';
import type { PublicClient } from 'viem';

type RawHead = { number?: Hex; hash?: Hex; timestamp?: Hex; mixHash?: Hex };

type BlockLike = { number: bigint | null; hash: Hex | null; timestamp: bigint; mixHash?: Hex };

/**
 * Block time in ms. Since BEP-520 BSC headers keep seconds in `timestamp`
 * and the millisecond remainder (0–999) in the low bytes of `mixHash`.
 * Falls back to second precision when mixHash doesn't carry it.
 */
export function blockTimeMs(block: Pick<BlockLike, 'timestamp' | 'mixHash'>): number {
  const base = Number(block.timestamp) * 1000;
  if (!block.mixHash) return base;
  const v = BigInt(block.mixHash);
  return v < 1000n ? base + Number(v) : base;
}

export function toHeadSample(block: BlockLike, prev: HeadSample | undefined, receivedAtMs: number): HeadSample {
  if (block.number === null || block.hash === null) throw new Error('pending block has no number/hash');
  const t = blockTimeMs(block);
  const gap = prev ? Math.max(0, Number(block.number - prev.number) - 1) : 0;
  return {
    number: block.number,
    hash: block.hash,
    blockTimeMs: t,
    receivedAtMs,
    lagMs: receivedAtMs - t,
    ...(prev ? { intervalMs: receivedAtMs - prev.receivedAtMs } : {}),
    gap,
  };
}

export type HeadSummary = {
  heads: number;
  missed: number;
  reorgsOrRepeats: number;
  malformed: number;
  lagP50: number;
  lagP95: number;
  intervalP50: number;
  intervalP95: number;
};

export type HeadMonitorOptions = {
  client: PublicClient;
  onHead?: (h: HeadSample) => void;
  onError?: (e: Error) => void;
  /** Rolling window for percentiles. */
  window?: number;
};

/** Subscribes to new heads (WS `newHeads`, or HTTP polling) and keeps lag/interval stats. */
export class HeadMonitor {
  private last: HeadSample | undefined;
  private readonly lag: RollingStats;
  private readonly interval: RollingStats;
  private heads = 0;
  private missed = 0;
  private repeats = 0;
  private malformed = 0;
  private unwatch: (() => void) | undefined;

  constructor(private readonly opts: HeadMonitorOptions) {
    this.lag = new RollingStats(opts.window ?? 2000);
    this.interval = new RollingStats(opts.window ?? 2000);
  }

  get latest(): HeadSample | undefined {
    return this.last;
  }

  start(): void {
    const transport = this.opts.client.transport as unknown as {
      type: string;
      subscribe?: (args: {
        params: ['newHeads'];
        onData: (d: { result?: RawHead }) => void;
        onError: (e: Error) => void;
      }) => Promise<{ unsubscribe: () => Promise<unknown> }>;
    };

    if (transport.type === 'webSocket' && transport.subscribe) {
      // Raw newHeads: no extra getBlock round trip per head (viem's watchBlocks does one,
      // and silently drops the head when that call fails).
      let active = true;
      let unsub: (() => Promise<unknown>) | undefined;
      transport
        .subscribe({
          params: ['newHeads'],
          onData: (d) => this.onRaw(d?.result),
          onError: (e) => this.opts.onError?.(e),
        })
        .then((s) => {
          unsub = s.unsubscribe;
          if (!active) void unsub();
        })
        .catch((e: Error) => this.opts.onError?.(e));
      this.unwatch = () => {
        active = false;
        if (unsub) void unsub().catch(() => {});
      };
      return;
    }

    // HTTP: poll (pollingInterval on the client).
    this.unwatch = this.opts.client.watchBlocks({
      emitMissed: false,
      includeTransactions: false,
      onBlock: (block) => this.onBlockSafe(block as BlockLike | undefined),
      onError: (e) => this.opts.onError?.(e),
    });
  }

  private onRaw(r: RawHead | undefined): void {
    const receivedAtMs = Date.now();
    if (!r?.number || !r.hash || !r.timestamp) {
      this.malformed++;
      return;
    }
    this.onBlockSafe(
      { number: BigInt(r.number), hash: r.hash, timestamp: BigInt(r.timestamp), ...(r.mixHash ? { mixHash: r.mixHash } : {}) },
      receivedAtMs,
    );
  }

  /** A malformed message must never crash the hot process: drop it and count it. */
  private onBlockSafe(block: BlockLike | undefined, receivedAtMs = Date.now()): void {
    try {
      if (!block || block.number == null || block.hash == null) {
        this.malformed++;
        return;
      }
      this.ingest(block, receivedAtMs);
    } catch (e) {
      this.malformed++;
      this.opts.onError?.(e as Error);
    }
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  ingest(block: BlockLike, receivedAtMs: number): HeadSample | undefined {
    if (this.last && block.number !== null && block.number <= this.last.number) {
      this.repeats++;
      return undefined;
    }
    const h = toHeadSample(block, this.last, receivedAtMs);
    this.heads++;
    this.missed += h.gap;
    this.lag.push(h.lagMs);
    if (h.intervalMs !== undefined) this.interval.push(h.intervalMs);
    this.last = h;
    this.opts.onHead?.(h);
    return h;
  }

  summary(): HeadSummary {
    return {
      heads: this.heads,
      missed: this.missed,
      reorgsOrRepeats: this.repeats,
      malformed: this.malformed,
      lagP50: this.lag.percentile(50),
      lagP95: this.lag.percentile(95),
      intervalP50: this.interval.percentile(50),
      intervalP95: this.interval.percentile(95),
    };
  }
}

/** Blocks the subscription head trails a reference RPC by (positive = we are behind). */
export async function headDelta(subscriptionHead: bigint, reference: PublicClient): Promise<number> {
  const ref = await reference.getBlockNumber({ cacheTime: 0 });
  return Number(ref - subscriptionHead);
}
