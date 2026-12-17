import type { Address } from '@lh/shared';
import type { PublicClient } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { Position } from './manager';
import { TrapRecovery, type RecoveryDeps } from './recovery';

const sim = vi.hoisted(() => ({ ok: true as boolean }));
vi.mock('../execution/paperSim', async (orig) => {
  const real = await orig<typeof import('../execution/paperSim')>();
  return {
    ...real,
    simulateRoundTrip: vi.fn(async () =>
      sim.ok ? { ok: true, qty: 1n, bnbBack: 1n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 } : { ok: false, stage: 'sell', error: 'TRANSFER_FROM_FAILED' },
    ),
  };
});

const E18 = 10n ** 18n;
const TOKEN = '0x00000000000000000000000000000000000000aa' as Address; // token0
const EX = '0x00000000000000000000000000000000000000ee' as Address;
const pos = (o: Partial<Position> = {}): Position =>
  ({ id: 'p1', token: TOKEN, pair: '0x00000000000000000000000000000000000000bb', symbol: 'TST', profile: 'open-lp', tokenIs0: true, qty0: 1000n * E18, qtyOpen: 1000n * E18,
     costWei: E18 / 1000n, sellTaxBps: 0, mode: 'LIVE', status: 'trapped', closedAt: Date.now() - 60_000, ...o }) as Position;

function setup(o: { poolBnb?: bigint; held?: bigint; transferReverts?: boolean; p?: Position; lockUntilSec?: bigint } = {}) {
  const client = {
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'freezeUntil') {
        if (o.lockUntilSec === undefined) throw new Error('no such function');
        return o.lockUntilSec;
      }
      return functionName === 'getReserves' ? [1_000_000n * E18, (o.poolBnb ?? 100n) * E18, 0] : (o.held ?? 1000n * E18);
    }),
    call: vi.fn(async () => {
      if (o.transferReverts) throw new Error('Token is frozen: transfer not allowed');
      return { data: '0x' };
    }),
  } as unknown as PublicClient;
  const revive = vi.fn((_p: Position, _q: bigint, _w: string): string | null => null);
  const p = o.p ?? pos();
  const d: RecoveryDeps = {
    client, router: TOKEN, wbnb: TOKEN, executor: () => EX, load: async () => [p], revive, gasPriceWei: () => 50_000_000n, log: () => {}, minPoolBnb: 0.5, minValueX: 3, retryMs: 600_000,
  };
  return { r: new TrapRecovery(d), revive, p };
}

describe('trapped-position recovery', () => {
  it('revives a LIVE position that sells again, with the executor balance as the amount', async () => {
    sim.ok = true;
    const { r, revive } = setup({ held: 400n * E18 });
    await r.sweep(24);
    expect(revive).toHaveBeenCalledTimes(1);
    expect(revive.mock.calls[0]![1]).toBe(400n * E18);
    expect(revive.mock.calls[0]![2]).toMatch(/token sells again/);
  });

  it('leaves rugged pools, frozen transfers and failing sell sims alone', async () => {
    sim.ok = true;
    expect(await setup({ poolBnb: 0n }).r.check(pos())).toMatchObject({ ok: false, why: expect.stringMatching(/rugged/) });
    expect(await setup({ transferReverts: true }).r.check(pos())).toMatchObject({ ok: false, why: expect.stringMatching(/frozen/) });
    expect(await setup({ held: 0n }).r.check(pos())).toMatchObject({ ok: false, final: true });
    sim.ok = false;
    expect(await setup().r.check(pos())).toMatchObject({ ok: false, why: expect.stringMatching(/sell sim/) });
    sim.ok = true;
  });

  it('paper positions skip the executor checks; retries wait retryMs; old traps are left', async () => {
    sim.ok = true;
    const { r, revive } = setup({ p: pos({ mode: 'PAPER' }), transferReverts: true });
    await r.sweep(24);
    await r.sweep(24); // within retryMs: not checked again
    expect(revive).toHaveBeenCalledTimes(1);
    const old = setup({ p: pos({ mode: 'PAPER', closedAt: Date.now() - 48 * 3_600_000 }) });
    await old.r.sweep(24);
    expect(old.revive).not.toHaveBeenCalled();
    // LIVE is kept past the window (timed locks), up to 14 days
    const live = setup({ p: pos({ closedAt: Date.now() - 48 * 3_600_000 }) });
    await live.r.sweep(24);
    expect(live.revive).toHaveBeenCalledTimes(1);
    const ancient = setup({ p: pos({ closedAt: Date.now() - 15 * 86_400_000 }) });
    await ancient.r.sweep(24);
    expect(ancient.revive).not.toHaveBeenCalled();
  });

  it('a timed holder lock: reports the unlock and checks again right after it', async () => {
    sim.ok = true;
    const now = Date.now();
    const unlockSec = BigInt(Math.floor(now / 1000) + 3600);
    const s = setup({ transferReverts: true, lockUntilSec: unlockSec });
    const c = await s.r.check(pos(), now);
    expect(c).toMatchObject({ ok: false, why: expect.stringMatching(/locks our executor until/), retryAt: Number(unlockSec) * 1000 + 30_000 });
    await s.r.sweep(24, now);
    await s.r.sweep(24, now + 20 * 60_000); // retryMs passed, but the lock has not lifted: no check
    expect(s.revive).not.toHaveBeenCalled();
    expect((s as unknown as { r: { checks: number } }).r.checks).toBe(2);
    // an expired lock (0 / past) falls back to the plain revert text
    expect(await setup({ transferReverts: true, lockUntilSec: 0n }).r.check(pos(), now)).toMatchObject({ why: expect.stringMatching(/frozen/) });
  });

  it('tryNow reports why it did not sell', async () => {
    sim.ok = true;
    expect(await setup({ poolBnb: 0n }).r.tryNow('p1', 'dashboard')).toMatch(/^not yet: pool holds/);
    expect(await setup().r.tryNow('p1', 'dashboard')).toMatch(/^selling/);
  });
});
