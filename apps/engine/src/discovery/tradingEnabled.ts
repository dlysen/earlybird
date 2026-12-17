import type { Address, Hex, LaunchEvent } from '@lh/shared';
import { erc20Abi, toFunctionSelector, type PublicClient } from 'viem';
import { BoundedMap } from './types';

/** Owner calls that typically switch trading on. No-arg ones always count; bool ones only with `true`. */
export const TRADING_SIGNATURES = [
  'enableTrading()',
  'openTrading()',
  'startTrading()',
  'launch()',
  'setTradingEnabled(bool)',
  'setTrading(bool)',
  'setTradingOpen(bool)',
  'tradingStatus(bool)',
  'setTradingStatus(bool)',
] as const;

const SELECTORS = new Map<string, { sig: string; boolArg: boolean }>(
  TRADING_SIGNATURES.map((s) => [toFunctionSelector(s), { sig: s, boolArg: s.endsWith('(bool)') }]),
);

export type TxLike = { hash: Hex; to: Address | null; input: Hex };

/** Pure: does this tx look like a trading switch-on? Returns the matched signature. */
export function matchTradingCall(tx: TxLike): string | undefined {
  if (!tx.to || tx.input.length < 10) return undefined;
  const m = SELECTORS.get(tx.input.slice(0, 10).toLowerCase());
  if (!m) return undefined;
  if (m.boolArg) {
    // abi-encoded bool: 32 bytes, last byte 01
    if (tx.input.length !== 10 + 64 || !tx.input.endsWith('1')) return undefined;
  } else if (tx.input.length !== 10) return undefined;
  return m.sig;
}

type Candidate = { pool: Address; quote: Address };

/**
 * Scans each new block's transactions for trading switch-on calls to tokens we have seen a
 * pool for (from V2/V3 discovery). Needs full blocks: one eth_getBlockByNumber(n, true) per head.
 */
export class TradingEnabledScanner {
  private readonly candidates = new BoundedMap<string, Candidate>(100_000);
  scannedBlocks = 0;
  matches = 0;
  /** Blocks we gave up on (not served after retries, or RPC error). Counted, not logged per block. */
  failedBlocks = 0;
  /** Block fetches that needed a retry (the reading node was behind the head announcer). */
  retries = 0;
  /** Full-block reads go here: ideally the same node that announced the head (the WS client). */
  private blockClient: PublicClient;

  constructor(
    private readonly client: PublicClient,
    private readonly chainId: number,
    private readonly emit: (e: LaunchEvent) => void,
    private readonly onError: (e: Error) => void,
  ) {
    this.blockClient = client;
  }

  /** Read blocks from the client whose newHeads we follow, so the block always exists there. */
  useBlockClient(c: PublicClient): void {
    this.blockClient = c;
  }

  /** Called by pool sources when a token gets a pool with a known quote. */
  watch(token: Address, pool: Address, quote: Address): void {
    this.candidates.set(token.toLowerCase(), { pool, quote });
  }

  get watching(): number {
    return this.candidates.size;
  }

  async scan(blockNumber: bigint): Promise<void> {
    let block;
    for (let attempt = 0; ; attempt++) {
      try {
        block = await this.blockClient.getBlock({ blockNumber, includeTransactions: true });
        break;
      } catch (e) {
        const notYet = (e as Error).name === 'BlockNotFoundError';
        if (notYet && attempt < 4) {
          this.retries++;
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        // Report the first failure and then every 100th: one line per block would flood the log.
        if (this.failedBlocks % 100 === 0) this.onError(e as Error);
        this.failedBlocks++;
        return;
      }
    }
    this.scannedBlocks++;
    for (const tx of block.transactions) {
      const sig = matchTradingCall(tx);
      if (!sig || !tx.to) continue;
      const c = this.candidates.get(tx.to.toLowerCase());
      if (!c) continue;
      const detectedAt = process.hrtime.bigint();
      void this.confirm(tx, c, sig, blockNumber, detectedAt);
    }
  }

  private async confirm(tx: TxLike, c: Candidate, sig: string, block: bigint, detectedAt: bigint): Promise<void> {
    try {
      const [receipt, liquidity] = await Promise.all([
        this.client.getTransactionReceipt({ hash: tx.hash }),
        this.client.readContract({ address: c.quote, abi: erc20Abi, functionName: 'balanceOf', args: [c.pool] }),
      ]);
      if (receipt.status !== 'success') return;
      this.matches++;
      this.emit({
        id: `${this.chainId}:trading-enabled:${tx.hash}:0`,
        chainId: this.chainId,
        source: 'trading-enabled',
        token: tx.to!,
        quote: c.quote,
        pool: c.pool,
        liquidityQuote: liquidity,
        block,
        txHash: tx.hash,
        deployer: receipt.from,
        notes: [sig],
        detectedAt,
      });
    } catch (e) {
      this.onError(e as Error);
    }
  }
}
