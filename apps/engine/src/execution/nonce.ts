/**
 * Local nonce manager (spec §7.5): hands out nonces without an RPC round trip, resyncs from the
 * chain's pending count on demand (after an error, or when the chain moved past us).
 *
 * Rule: a nonce taken but never broadcast leaves a gap that blocks every later tx, so the caller
 * must `release` it when signing or sending failed before any builder accepted it.
 */
export type NonceSource = { getTransactionCount(a: { address: `0x${string}`; blockTag: 'pending' | 'latest' }): Promise<number> };

export class NonceManager {
  private next: number | null = null;
  private syncing?: Promise<void>;

  constructor(
    private readonly client: NonceSource,
    private readonly address: `0x${string}`,
  ) {}

  async sync(): Promise<void> {
    this.syncing ??= this.client
      .getTransactionCount({ address: this.address, blockTag: 'pending' })
      .then((n) => {
        // never go backwards past nonces we already handed out and broadcast
        this.next = this.next === null ? n : Math.max(n, this.next);
      })
      .finally(() => (this.syncing = undefined));
    return this.syncing;
  }

  /** Hard reset to the chain (after "nonce too low" / "already known"). */
  async resync(): Promise<void> {
    this.next = null;
    await this.sync();
  }

  async take(): Promise<number> {
    if (this.next === null) await this.sync();
    return this.next!++;
  }

  /** Give back the most recent nonce if nothing was broadcast with it. */
  release(n: number): void {
    if (this.next === n + 1) this.next = n;
  }

  get peek(): number | null {
    return this.next;
  }
}
