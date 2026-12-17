/**
 * Trapped-position recovery. Some launches freeze transfers for minutes ("Token is frozen",
 * TRANSFER_FROM_FAILED) so bots' sells revert, then lift it and pump: on 2026-12-06, 7 of 137 TRAPPED
 * tokens sold again later, two of our LIVE ones at 19–25x entry. A TRAPPED position used to be final.
 *
 * Every `everyMs` (and on the operator's "Retry sell"), each position TRAPPED in the last `windowHours`
 * is re-checked, cheapest first:
 *   1. the pool still holds at least `minPoolBnb` and what is left is worth more than `minValueX`× a sell's gas;
 *   2. LIVE: the executor still holds the token and a transfer of it to the pair succeeds (eth_call
 *      from the executor: catches a freeze or blacklist on OUR holder, not just on fresh wallets);
 *   3. a fresh-address round trip sells (same sim as every planned exit).
 * All pass → manager.revive(): the normal planned exit sells everything (LIVE on-chain). A failing
 * retry traps it again; it is then retried after `retryMs` until it leaves the window.
 *
 * Timed holder locks (2026-12-06: owners setLock our executor for ~41.7 h right after the buy): when the
 * executor's transfer reverts, the token's `freezeUntil(executor)` is read; a future unlock schedules the
 * next check just after it. LIVE positions are kept up to `liveWindowHours` (past the normal window), checked
 * at most every `lateRetryMs`, so a lock longer than the window is still sold when it lifts.
 */
import type { Address } from '@lh/shared';
import { encodeFunctionData, parseAbi, type PublicClient } from 'viem';
import { simulateRoundTrip, v2AmountOut } from '../execution/paperSim';
import type { Position } from './manager';

const PAIR = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)']);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address, uint256) returns (bool)']);
const LOCK = parseAbi(['function freezeUntil(address) view returns (uint256)']);
/** Unlock times further out than this are treated as "locked for good" for scheduling (checked daily). */
const MAX_LOCK_WAIT_MS = 30 * 86_400_000;

export type RecoveryCheck =
  | { ok: true; qty: bigint; valueWei: bigint; poolWei: bigint }
  | { ok: false; why: string; final?: boolean; /** the token says our holder unlocks at this time (ms) */ retryAt?: number };

export type RecoveryDeps = {
  client: PublicClient;
  router: Address;
  wbnb: Address;
  /** LIVE positions' tokens sit in the executor; null = no LIVE config (paper only). */
  executor: () => Address | null;
  load: (id?: string) => Promise<Position[]>;
  /** revive in the manager that owns the position's book; returns an error text or null */
  revive: (p: Position, qty: bigint, why: string) => string | null;
  gasPriceWei: () => bigint;
  log: (m: string) => void;
  onRecovering?: (p: Position, c: Extract<RecoveryCheck, { ok: true }>) => void;
  minPoolBnb: number;
  minValueX: number;
  retryMs: number;
  /** LIVE trapped positions stay in the sweep this long (hours), past `windowHours`; default 14 days */
  liveWindowHours?: number;
  /** how often a LIVE position past the normal window is checked; default 30 min */
  lateRetryMs?: number;
};

export class TrapRecovery {
  private readonly next = new Map<string, number>(); // position id → earliest next check
  private running = false;
  checks = 0;
  revived = 0;

  constructor(private readonly d: RecoveryDeps) {}

  /** One pass over the recent TRAPPED positions. */
  async sweep(windowHours: number, now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const ps = await this.d.load().catch(() => [] as Position[]);
      for (const p of ps) {
        if ((this.next.get(p.id) ?? 0) > now) continue;
        const age = p.closedAt === null ? 0 : now - p.closedAt;
        const late = age > windowHours * 3_600_000;
        if (late && (p.mode !== 'LIVE' || age > (this.d.liveWindowHours ?? 14 * 24) * 3_600_000)) continue;
        this.next.set(p.id, now + (late ? Math.max(this.d.retryMs, this.d.lateRetryMs ?? 30 * 60_000) : this.d.retryMs));
        const c = await this.check(p, now);
        if (c.ok) this.start(p, c, 'token sells again');
        else if (c.final) this.next.set(p.id, Number.MAX_SAFE_INTEGER);
        else if (c.retryAt) this.next.set(p.id, Math.min(c.retryAt, now + 86_400_000));
      }
      if (this.next.size > 5_000) this.next.delete(this.next.keys().next().value!);
    } finally {
      this.running = false;
    }
  }

  /** Operator "Retry sell": check one position now. Returns what happened. */
  async tryNow(id: string, by: string): Promise<string> {
    const [p] = await this.d.load(id).catch(() => [] as Position[]);
    if (!p) return 'no TRAPPED position with that id';
    const c = await this.check(p);
    if (!c.ok) return `not yet: ${c.why}`;
    const err = this.start(p, c, `retry by ${by}`);
    return err ?? `${p.profile === 'scout' ? 'reopened' : 'selling'}: worth ~${(Number(c.valueWei) / 1e18).toFixed(6)} BNB now`;
  }

  async check(p: Position, now = Date.now()): Promise<RecoveryCheck> {
    this.checks++;
    const c = this.d.client;
    let rt: bigint, rq: bigint;
    try {
      const [r0, r1] = await c.readContract({ address: p.pair, abi: PAIR, functionName: 'getReserves' });
      [rt, rq] = p.tokenIs0 ? [r0, r1] : [r1, r0];
    } catch {
      return { ok: false, why: 'pool unreadable' };
    }
    if (Number(rq) / 1e18 < this.d.minPoolBnb) return { ok: false, why: `pool holds ${(Number(rq) / 1e18).toFixed(3)} BNB (rugged)` };

    let qty = p.qtyOpen;
    if (p.mode === 'LIVE') {
      const ex = this.d.executor();
      if (!ex) return { ok: false, why: 'LIVE not configured' };
      const held = await c.readContract({ address: p.token, abi: ERC20, functionName: 'balanceOf', args: [ex] }).catch(() => null);
      if (held === null) return { ok: false, why: 'balance unreadable' };
      if (held <= 0n) return { ok: false, why: 'the executor holds none of it', final: true };
      qty = held < qty || qty <= 0n ? held : qty;
      try {
        await c.call({ account: ex, to: p.token, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [p.pair, qty] }) });
      } catch (e) {
        // a timed holder lock (setLock / freezeUntil): wait for it instead of polling blindly
        const until = await c.readContract({ address: p.token, abi: LOCK, functionName: 'freezeUntil', args: [ex] }).catch(() => null);
        const ms = until !== null && until > 0n && until < 10n ** 12n ? Number(until) * 1000 : null;
        if (ms !== null && ms > now) {
          return {
            ok: false,
            why: `the token locks our executor until ${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
            ...(ms - now <= MAX_LOCK_WAIT_MS && { retryAt: ms + 30_000 }),
          };
        }
        return { ok: false, why: `transfer from the executor reverts (${shortErr(e)})` };
      }
    }
    if (qty <= 0n) return { ok: false, why: 'nothing left', final: true };

    const valueWei = (v2AmountOut(qty, rt, rq) * BigInt(10_000 - p.sellTaxBps)) / 10_000n;
    const sellGas = 300_000n * this.d.gasPriceWei();
    if (Number(valueWei) < Number(sellGas) * this.d.minValueX) return { ok: false, why: `worth ${(Number(valueWei) / 1e18).toFixed(8)} BNB, not worth a sell` };

    const sim = await simulateRoundTrip(c, { router: this.d.router, wbnb: this.d.wbnb, token: p.token, sizeWei: p.costWei / 10n || 1n }).catch(
      (e: Error) => ({ ok: false as const, stage: 'rpc', error: e.message }),
    );
    if (!sim.ok) return { ok: false, why: `sell sim fails at ${sim.stage}` };
    return { ok: true, qty, valueWei, poolWei: rq };
  }

  private start(p: Position, c: Extract<RecoveryCheck, { ok: true }>, why: string): string | null {
    const detail = `${why}: ~${(Number(c.valueWei) / 1e18).toFixed(6)} BNB, pool ${(Number(c.poolWei) / 1e18).toFixed(1)} BNB`;
    this.d.onRecovering?.(p, c);
    const err = this.d.revive(p, c.qty, detail);
    if (err) this.d.log(`[recover] ${p.symbol ?? p.token} ${p.id}: ${err}`);
    else this.revived++;
    return err;
  }
}

const shortErr = (e: unknown) => String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 80);
