/**
 * Entry guards (spec §7.8): node lag, kill switch (Redis `lh:kill`), daily spend and daily realized
 * loss caps (UTC day), and the TRAPPED streak breaker. They stop NEW entries only; exits always run.
 */
export type PauseReason = 'node-lag' | 'kill-switch' | 'daily-loss' | 'trapped-streak';

export type Caps = { maxOpen: number; maxDailySpendWei: bigint; maxDailyLossWei: bigint; trappedStreak: number };

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

export class Guards {
  private readonly reasons = new Set<PauseReason>();

  private day = dayOf(Date.now());
  spentWei = 0n;
  realizedWei = 0n;
  trappedRow = 0;

  constructor(
    private readonly maxNodeLagBlocks: number,
    private readonly log: (msg: string) => void,
    private readonly caps: Caps = { maxOpen: 5, maxDailySpendWei: 10n ** 18n, maxDailyLossWei: 5n * 10n ** 17n, trappedStreak: 3 },
  ) {}

  private set(reason: PauseReason, on: boolean, why: string): void {
    if (on && !this.reasons.has(reason)) {
      this.reasons.add(reason);
      this.log(`PAUSE entries: ${why}`);
    } else if (!on && this.reasons.delete(reason)) {
      this.log(`RESUME entries: ${reason} cleared`);
    }
  }

  private rollDay(now = Date.now()): void {
    const d = dayOf(now);
    if (d === this.day) return;
    this.day = d;
    this.spentWei = 0n;
    this.realizedWei = 0n;
    this.set('daily-loss', false, '');
  }

  /**
   * Today's (UTC) spend and realized PnL from before this process started (the DB), so a restart can't
   * reset the daily caps: the loss cap re-pauses at once if today's loss is already over it.
   * Added to what this process counted so far; ignored if `day` is not today.
   */
  seed(s: { day: string; spentWei: bigint; realizedWei: bigint }, now = Date.now()): void {
    this.rollDay(now);
    if (s.day !== this.day) return;
    this.spentWei += s.spentWei;
    this.realizedWei += s.realizedWei;
    this.log(`seeded today: spent ${Number(this.spentWei) / 1e18} BNB, realized ${Number(this.realizedWei) / 1e18} BNB`);
    if (-this.realizedWei >= this.caps.maxDailyLossWei) this.set('daily-loss', true, `daily realized loss ${Number(-this.realizedWei) / 1e18} BNB hit the cap (incl. before restart)`);
  }

  /** Kill switch state, polled from Redis. */
  setKill(on: boolean): void {
    this.set('kill-switch', on, 'kill switch ON');
  }

  /** Why a new entry of `sizeWei` can't go ahead now (null = allowed). */
  entryBlock(sizeWei: bigint, openCount: number): string | null {
    this.rollDay();
    if (this.reasons.size) return `paused:${[...this.reasons].join(',')}`;
    if (openCount >= this.caps.maxOpen) return 'max-open-positions';
    if (this.spentWei + sizeWei > this.caps.maxDailySpendWei) return 'daily-spend-cap';
    return null;
  }

  onEntry(sizeWei: bigint): void {
    this.rollDay();
    this.spentWei += sizeWei;
  }

  /** A reserved entry that never filled (live buy refused / dropped / reverted: value not spent). */
  refund(sizeWei: bigint): void {
    this.spentWei = this.spentWei > sizeWei ? this.spentWei - sizeWei : 0n;
  }

  /** A closed position: realized PnL (wei, signed) and whether it ended TRAPPED. */
  onClose(pnlWei: bigint, trapped: boolean): void {
    this.rollDay();
    this.realizedWei += pnlWei;
    this.trappedRow = trapped ? this.trappedRow + 1 : 0;
    if (-this.realizedWei >= this.caps.maxDailyLossWei) this.set('daily-loss', true, `daily realized loss ${Number(-this.realizedWei) / 1e18} BNB hit the cap`);
    if (this.trappedRow >= this.caps.trappedStreak) this.set('trapped-streak', true, `${this.trappedRow} TRAPPED positions in a row`);
  }

  /** Manual reset of the trapped breaker (dashboard, Phase 6). */
  clearTrapped(): void {
    this.trappedRow = 0;
    this.set('trapped-streak', false, '');
  }

  get entriesAllowed(): boolean {
    return this.reasons.size === 0;
  }

  get pausedFor(): PauseReason[] {
    return [...this.reasons];
  }

  /** `delta` = blocks our subscription head trails the reference RPC by. */
  observeNodeLag(delta: number): void {
    const lagging = delta > this.maxNodeLagBlocks;
    if (lagging && !this.reasons.has('node-lag')) {
      this.reasons.add('node-lag');
      this.log(`PAUSE entries: node ${delta} blocks behind (limit ${this.maxNodeLagBlocks})`);
    } else if (!lagging && this.reasons.delete('node-lag')) {
      this.log(`RESUME entries: node lag ${delta} blocks`);
    }
  }
}
