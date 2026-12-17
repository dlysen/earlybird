import type { Address, Hex, LaunchEvent } from '@lh/shared';

/** Minimal raw log shape (as delivered by eth_subscribe / eth_getLogs). Hex strings, unparsed. */
export type RawLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex | null;
  transactionHash: Hex | null;
  logIndex: Hex | null;
  removed?: boolean;
};

/** A source's verdict on one log. `launch` goes through the shared gates; `track` is internal bookkeeping. */
export type SourceResult = { kind: 'launch'; event: Omit<LaunchEvent, 'chainId' | 'detectedAt'> } | { kind: 'none' };

export interface DiscoverySource {
  readonly name: LaunchEvent['source'];
  /** topic0 values this source wants. The router subscribes to the union. */
  readonly topics: readonly Hex[];
  onLog(log: RawLog): SourceResult;
}

export const NONE: SourceResult = { kind: 'none' };

export function logId(chainId: number, source: string, log: RawLog): string {
  return `${chainId}:${source}:${log.transactionHash}:${log.logIndex ? Number(log.logIndex) : 0}`;
}

/** Bounded FIFO set: old keys fall out so memory stays flat on a long run. */
export class BoundedSet<K> {
  private readonly set = new Set<K>();
  constructor(private readonly max: number) {}
  has(k: K): boolean {
    return this.set.has(k);
  }
  add(k: K): void {
    if (this.set.has(k)) return;
    this.set.add(k);
    if (this.set.size > this.max) this.set.delete(this.set.values().next().value as K);
  }
  get size(): number {
    return this.set.size;
  }
}

/** Bounded FIFO map with the same eviction rule. */
export class BoundedMap<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly max: number) {}
  get(k: K): V | undefined {
    return this.map.get(k);
  }
  set(k: K, v: V): void {
    if (!this.map.has(k) && this.map.size >= this.max) this.map.delete(this.map.keys().next().value as K);
    this.map.set(k, v);
  }
  delete(k: K): boolean {
    return this.map.delete(k);
  }
  get size(): number {
    return this.map.size;
  }
}
