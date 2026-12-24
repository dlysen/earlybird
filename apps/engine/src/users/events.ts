// Indexes every EarlyBird executor event into MariaDB (eb_events) so the API can serve each user's trade
// history. Public BSC RPCs keep only ~37 h of logs and answer older ranges with an EMPTY result, so the
// scan position is saved in the DB: a restart resumes from it instead of rescanning from the deploy block.
// A range is written before the position moves past it; rows are keyed by (chain, block, logIndex), so
// re-scanning a range after a crash is a no-op.
import { getAddress, parseEventLogs, type Address, type Log, type PublicClient } from 'viem';
import { EB_EXECUTOR_ABI } from '@lh/chain/abi/earlyBird';

export type EbEventRow = {
  chainId: number;
  block: bigint;
  logIndex: number;
  executor: string;
  txHash: string;
  event: string;
  user: string | null;
  lotId: bigint | null;
  token: string | null;
  args: Record<string, string | boolean | number>;
};

export type EventIndexerOptions = {
  client: PublicClient;
  chainId: number;
  executor: Address;
  deployBlock: bigint;
  /** getLogs range per request (publicnode answers up to ~5000) */
  chunk?: bigint;
  intervalSec?: number;
  store: {
    loadPosition(): Promise<bigint | null>;
    savePosition(block: bigint): Promise<void>;
    write(rows: EbEventRow[]): Promise<void>;
  };
  log: (m: string) => void;
  /** warn when a scan starts this many blocks behind the head (likely pruned on public RPCs) */
  prunedWarnBlocks?: bigint;
};

/** One decoded log -> one row. uint256 args become decimal strings (JSON-safe). */
export function toRow(chainId: number, executor: Address, l: { eventName: string; args: unknown; blockNumber: bigint | null; logIndex: number | null; transactionHash: string | null }): EbEventRow | null {
  if (l.blockNumber === null || l.logIndex === null || !l.transactionHash) return null; // pending logs: skip
  const raw = (l.args ?? {}) as Record<string, unknown>;
  const args: Record<string, string | boolean | number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'bigint') args[k] = v.toString();
    else if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') args[k] = v;
  }
  const addr = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null);
  return {
    chainId,
    block: l.blockNumber,
    logIndex: l.logIndex,
    executor: executor.toLowerCase(),
    txHash: l.transactionHash,
    event: l.eventName,
    user: addr(raw.user),
    lotId: typeof raw.lotId === 'bigint' ? raw.lotId : null,
    token: addr(raw.token),
    args,
  };
}

export class EventIndexer {
  private scannedTo = -1n;
  private loaded = false;
  private running = false;
  private savedAt = 0;
  private timer?: NodeJS.Timeout;
  /** last block written, for /health */
  indexedTo = -1n;
  lastError: string | null = null;

  constructor(private readonly o: EventIndexerOptions) {}

  start(): void {
    const tick = () => void this.tick();
    tick();
    this.timer = setInterval(tick, (this.o.intervalSec ?? 10) * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message.split('\n')[0]!.slice(0, 200);
      this.o.log(`[events] index failed: ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }

  private async run(): Promise<void> {
    const { client, store } = this.o;
    if (!this.loaded) {
      const saved = await store.loadPosition(); // throws when the DB is down: retried next tick, never a blind rescan
      if (saved !== null) this.scannedTo = saved;
      this.loaded = true;
    }
    const head = await client.getBlockNumber({ cacheTime: 0 });
    let from = this.scannedTo < 0n ? this.o.deployBlock : this.scannedTo + 1n;
    if (head - from > (this.o.prunedWarnBlocks ?? 250_000n)) this.o.log(`[events] scanning from block ${from}, ${head - from} blocks behind: public RPCs may have pruned these logs`);
    const chunk = this.o.chunk ?? 2_000n;
    const executor = getAddress(this.o.executor);
    const start = from;
    let savedTo = this.scannedTo;
    while (from <= head) {
      const to = from + chunk - 1n < head ? from + chunk - 1n : head;
      const raw = (await client.getLogs({ address: executor, fromBlock: from, toBlock: to })) as Log[];
      const rows = parseEventLogs({ abi: EB_EXECUTOR_ABI, logs: raw, strict: false })
        .map((l) => toRow(this.o.chainId, executor, l as never))
        .filter((r): r is EbEventRow => r !== null);
      if (rows.length) await store.write(rows); // must land before the position moves on
      this.scannedTo = to;
      this.indexedTo = to;
      from = to + 1n;
      // the position: at once after rows, otherwise about once a minute (a restart re-scans at most that much)
      if (rows.length || Date.now() - this.savedAt > 60_000) {
        await store.savePosition(to);
        this.savedAt = Date.now();
        savedTo = to;
      }
    }
    // after a catch-up (more than one chunk), store where it ended so a restart doesn't redo it
    if (this.scannedTo > savedTo && this.scannedTo - start >= chunk) {
      await store.savePosition(this.scannedTo);
      this.savedAt = Date.now();
    }
  }
}
