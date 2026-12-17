/**
 * Sell probes (docs/exit-sweep.md): a timeline of "could we still sell this token right now?" for every
 * held token, so later backtests know WHEN a token turned unsellable (TRANSFER_FROM_FAILED, sells
 * blocked, tax switched on) instead of only noticing it when an exit was tried.
 *
 * Every position manager (the real book and each shadow lane) re-simulates its open positions' sells on
 * a short interval. Lanes often hold the same token, so the periodic sims share one result per token
 * within `maxAgeMs`, and each fresh sim is recorded once (DB, off the hot path). The first emergency
 * (pool BNB pulled / drained / forged supply) seen on a token is recorded too: the rug moment.
 */
import type { Address } from '@lh/shared';
import type { RoundTrip } from '../execution/paperSim';

export type Probe = {
  launchId: string;
  token: Address;
  /** head the probe ran at (latest state); null before the first head */
  block: bigint | null;
  /** ms since the probing position opened */
  heldMs: number;
  kind: 'sell-sim' | 'emergency';
  ok: boolean;
  /** failing stage of the sim ('buy' | 'approve' | 'sell' | …), or null */
  stage: string | null;
  detail: string | null;
  sellTaxBps: number | null;
  multiple: number;
  peak: number;
  at: number;
};

type Holder = { launchId: string; token: Address; openedAt: number; lastMultiple: number; peakMultiple: number };

export class SellProbes {
  private readonly last = new Map<string, { at: number; p: Promise<RoundTrip> }>();
  private readonly rugged = new Set<string>();

  constructor(
    readonly maxAgeMs: number,
    private readonly record?: (p: Probe) => void,
  ) {}

  /**
   * Run (or share) a sell sim for this position's token. `fresh` = an exit is about to be planned:
   * never reuse an older result, but still record it.
   */
  sim(pos: Holder, block: bigint | null, run: () => Promise<RoundTrip>, fresh = false, now = Date.now()): Promise<RoundTrip> {
    const c = this.last.get(pos.token);
    if (!fresh && c && now - c.at < this.maxAgeMs) return c.p;
    const p = run();
    this.last.delete(pos.token); // keep insertion order = age order for the trim below
    this.last.set(pos.token, { at: now, p });
    if (this.last.size > 2_000) this.last.delete(this.last.keys().next().value!);
    const base = { launchId: pos.launchId, token: pos.token, block, heldMs: now - pos.openedAt, kind: 'sell-sim' as const, multiple: pos.lastMultiple, peak: pos.peakMultiple, at: now };
    p.then(
      (r) =>
        this.record?.(
          r.ok
            ? { ...base, ok: true, stage: null, detail: null, sellTaxBps: r.sellTaxBps }
            : { ...base, ok: false, stage: r.stage, detail: r.error.slice(0, 160), sellTaxBps: null },
        ),
      (e: Error) => this.record?.({ ...base, ok: false, stage: 'rpc', detail: String(e?.message ?? e).slice(0, 160), sellTaxBps: null }),
    );
    return p;
  }

  /** First emergency seen on a token (any lane): the rug moment. */
  emergency(pos: Holder, block: bigint | null, detail: string, now = Date.now()): void {
    if (this.rugged.has(pos.token)) return;
    this.rugged.add(pos.token);
    if (this.rugged.size > 5_000) this.rugged.delete(this.rugged.values().next().value!);
    this.record?.({
      launchId: pos.launchId,
      token: pos.token,
      block,
      heldMs: now - pos.openedAt,
      kind: 'emergency',
      ok: false,
      stage: null,
      detail: detail.slice(0, 160),
      sellTaxBps: null,
      multiple: pos.lastMultiple,
      peak: pos.peakMultiple,
      at: now,
    });
  }
}
