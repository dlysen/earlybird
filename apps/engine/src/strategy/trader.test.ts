import { DEMO_LANES } from '@lh/shared';
import { describe, expect, it, vi } from 'vitest';
import type { LaunchCheck, LaunchLite } from '../risk/launchChecks';
import { Guards } from '../guards';
import { PaperTrader, SHADOW_LANES, type FlowVerdict, type ShadowLane, type VerdictRecord } from './trader';

const sim = vi.hoisted(() => ({ result: { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 } as unknown }));
vi.mock('../execution/paperSim', () => ({ simulateRoundTrip: vi.fn(async () => sim.result) }));

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const L = (id: string): LaunchLite =>
  ({ id, source: 'v2', token: `0x${id.padStart(40, '0')}`, quote: WBNB, pool: `0x${'5'.repeat(40)}` }) as unknown as LaunchLite;
const C = (o: Partial<LaunchCheck> = {}): LaunchCheck =>
  ({
    launchId: 'x', chainId: 56, token: '0x1', name: null, symbol: 'T', decimals: 18, checkedAt: 0, n: 1,
    mint: 'no', mintBy: null, upgradeable: false, lp: 'burned', lpBurnedBps: 10000, lpLockedBps: 0, lpDevBps: 0,
    lpLocker: null, lpUnlockAt: null, supplyForged: false, codeHash: null, knownScam: false,
    priceLaunch: 1, priceNow: 1, priceMax: 1, mcapNow: 1, liqNow: 5, liqMax: 5, ...o,
  }) as LaunchCheck;

class FakeManager {
  opened: string[] = [];
  args: { profile: string; pullAfterBlocks?: number }[] = [];
  held = new Set<string>();
  get openCount() { return this.held.size; }
  holds(t: string) { return this.held.has(t.toLowerCase()); }
  flag() {}
  openFrom(a: { token: string; profile: string; pullAfterBlocks?: number }) {
    this.args.push(a);
    this.held.add(a.token.toLowerCase());
    this.opened.push(a.profile);
    return { id: 'p' };
  }
}

function setup() {
  const real = new FakeManager();
  const lanes = SHADOW_LANES.filter((l) => !l.flagged && !l.sizeBnb && !l.obeyFlags && !l.obeyRisk && l.name !== 'shadow-first-buyer').map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, manager: new FakeManager() }));
  const verdicts: VerdictRecord[] = [];
  const trader = new PaperTrader(
    {} as never,
    { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500 },
    real as never,
    new Guards(3, () => {}),
    () => 'renounced',
    (v) => verdicts.push(v),
    () => {},
    lanes as unknown as ShadowLane[],
  );
  const run = async (id: string, c: LaunchCheck) => {
    trader.consider(L(id), Date.now(), c);
    await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
  };
  return { real, lanes, verdicts, trader, run };
}

describe('paper trader shadow lanes', () => {
  it('real entry on a safe launch; shadow lanes stay out', async () => {
    const t = setup();
    await t.run('1', C());
    expect(t.real.opened).toEqual(['safe']);
    expect(t.lanes.map((l) => l.manager.opened.length)).toEqual([0, 0, 0]);
  });

  it('dev-held LP: both lanes enter, the real book skips', async () => {
    const t = setup();
    await t.run('2', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual([]);
    expect(t.lanes.map((l) => l.manager.opened)).toEqual([['shadow-lp'], ['shadow-lp-fast'], ['shadow-open']]);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: false, reasons: ['lp-dev-held'] });
  });

  it('a lane with its own size gets the shared sim scaled to that size', async () => {
    const t = setup();
    const got: { size: bigint; qty: bigint; back: bigint }[] = [];
    const sized = { name: 'shadow-be-trail', ignore: new Set(['lp-dev-held']), maxOpen: 30, sizeWei: 400n,
      manager: Object.assign(new FakeManager(), { openFrom: (a: { sizeWei: bigint; token: string }, sm: { qty: bigint; bnbBack: bigint }) => (got.push({ size: a.sizeWei, qty: sm.qty, back: sm.bnbBack }), { id: 'p' }) }) };
    (t.trader as unknown as { lanes: unknown[] }).lanes.push(sized);
    (t.trader as unknown as { laneDone: Map<string, Set<string>> }).laneDone.set('shadow-be-trail', new Set());
    await t.run('2b', C({ lp: 'dev-held' }));
    expect(got).toEqual([{ size: 400n, qty: 40n, back: 396n }]); // book size 100: sim qty 10 / back 99, ×4
  });

  it('mint function: only shadow-open enters', async () => {
    const t = setup();
    await t.run('3', C({ mint: 'function', lp: 'dev-held' }));
    expect(t.lanes.map((l) => l.manager.opened.length)).toEqual([0, 0, 1]);
  });

  it('never shadows scams, rugs or honeypots', async () => {
    const t = setup();
    await t.run('4', C({ knownScam: true, lp: 'dev-held' }));
    sim.result = { ok: false, stage: 'sell', error: 'x' };
    await t.run('5', C({ lp: 'dev-held' }));
    expect(t.lanes.map((l) => l.manager.opened.length)).toEqual([0, 0, 0]);
    // a honeypot is final: a later check does not re-simulate
    await t.run('5', C({ lp: 'dev-held' }));
    expect(t.verdicts.filter((v) => v.launchId === '5')).toHaveLength(1);
  });
});

it('every demo lane is a real shadow lane', () => {
  const names = SHADOW_LANES.map((l) => l.name);
  for (const l of DEMO_LANES) expect(names).toContain(l);
});

describe('LIVE entries', () => {
  const OK = { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 };

  function liveSetup(active: boolean, fill: unknown) {
    sim.result = OK;
    const real = new (class extends FakeManager {
      live: unknown[] = [];
      openLive(a: { token: string; profile: string; sizeWei: bigint }, f: unknown) {
        this.held.add(a.token.toLowerCase());
        this.live.push({ size: a.sizeWei, f });
        return { id: 'L' };
      }
    })();
    const guards = new Guards(3, () => {}, { maxOpen: 5, maxDailySpendWei: 1000n, maxDailyLossWei: 1000n, trappedStreak: 3 });
    const fails: string[] = [];
    const buys: unknown[] = [];
    const live = {
      active: () => active,
      sizeWei: 7n,
      tipWei: 0n,
      slippageBps: 1000,
      head: () => 123n,
      buy: vi.fn(async (a: unknown) => (buys.push(a), fill)),
      onFail: (t: string) => fails.push(t),
      funds: vi.fn((_s: bigint): string | null => null),
    };
    const verdicts: VerdictRecord[] = [];
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500 },
      real as never,
      guards,
      () => 'renounced',
      (v) => verdicts.push(v),
      () => {},
      [],
      live as never,
    );
    const run = async (id: string) => {
      trader.consider(L(id), Date.now(), C());
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    return { real, guards, fails, buys, verdicts, run, live };
  }

  it('paper-trades while not armed', async () => {
    const t = liveSetup(false, null);
    await t.run('10');
    expect(t.real.opened).toEqual(['safe']);
    expect(t.live.buy).not.toHaveBeenCalled();
    expect(t.guards.spentWei).toBe(100n); // paper size
  });

  it('buys live at the live size when armed, with the sim as expected tokens', async () => {
    const t = liveSetup(true, { ok: true, hash: '0xab', block: 124n, gasUsed: 1n, gasPriceWei: 1n, firstBuilder: 'x', inclusionMs: 5, tokensOut: 9n, testBack: 0n });
    await t.run('11');
    expect(t.buys[0]).toMatchObject({ sizeWei: 7n, expectedTokens: 10n, head: 123n });
    expect(t.real.live).toHaveLength(1);
    expect(t.real.opened).toEqual([]); // no paper position
    expect(t.guards.spentWei).toBe(7n);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: true });
  });

  it('skips a live buy that would eat the exit-gas reserve: no buy, no spend, no paper fill', async () => {
    const t = liveSetup(true, null);
    t.live.funds.mockReturnValue('hot wallet 0.0024 BNB < buy 0.00102 + reserve 0.002 BNB');
    await t.run('13');
    expect(t.live.buy).not.toHaveBeenCalled();
    expect(t.real.live).toHaveLength(0);
    expect(t.real.opened).toEqual([]);
    expect(t.guards.spentWei).toBe(0n);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: false, reasons: ['live-low-balance'] });
  });

  it('a failed live buy refunds the cap, alerts, and is final for that launch', async () => {
    const t = liveSetup(true, { ok: false, stage: 'revert', error: 'reverted on-chain' });
    await t.run('12');
    expect(t.real.live).toHaveLength(0);
    expect(t.guards.spentWei).toBe(0n);
    expect(t.fails[0]).toMatch(/LIVE buy failed.*revert/);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: false, reasons: ['live-revert'] });
    await t.run('12'); // same launch again: no second attempt
    expect(t.live.buy).toHaveBeenCalledTimes(1);
  });
});

describe('REAL_IGNORE_REASONS', () => {
  function withIgnore(ignore: string[]) {
    sim.result = { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 };
    const real = new FakeManager();
    const verdicts: VerdictRecord[] = [];
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, realIgnore: new Set(ignore) },
      real as never,
      new Guards(3, () => {}),
      () => 'renounced',
      (v) => verdicts.push(v),
      () => {},
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    return { real, verdicts, run };
  }

  it('the real book takes a dev-held-LP launch as open-lp when told to ignore LP rules', async () => {
    const t = withIgnore(['lp-dev-held']);
    await t.run('30', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual(['open-lp']);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: true });
  });

  it('never ignores a reason that is not listed, a scam, or a honeypot', async () => {
    const t = withIgnore(['lp-dev-held']);
    await t.run('31', C({ lp: 'dev-held', mint: 'function' }));
    await t.run('32', C({ lp: 'dev-held', knownScam: true }));
    sim.result = { ok: false, stage: 'sell', error: 'x' };
    await t.run('33', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual([]);
  });

  it('empty list = Safe/Relaxed only', async () => {
    const t = withIgnore([]);
    await t.run('34', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual([]);
  });
});

describe('red flags', () => {
  it('a red-flagged launch is refused by the real book and every shadow lane, and is final', async () => {
    sim.result = { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 };
    const real = new FakeManager();
    const lanes = SHADOW_LANES.filter((l) => !l.flagged && !l.sizeBnb && !l.obeyFlags).map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, manager: new FakeManager() }));
    const verdicts: VerdictRecord[] = [];
    const redFlags = vi.fn(async (l: LaunchLite) => (l.id === '40' || l.id === '41' ? ['red-flag:suffix'] : []));
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, redFlags },
      real as never, new Guards(3, () => {}), () => 'renounced', (v) => verdicts.push(v), () => {}, lanes as unknown as ShadowLane[],
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    await run('40', C()); // would be a Safe entry
    await run('41', C({ lp: 'dev-held' })); // would be a shadow entry
    await run('42', C()); // clean: enters
    expect(real.opened).toEqual(['safe']);
    expect(lanes.every((l) => l.manager.opened.length === 0)).toBe(true);
    expect(verdicts.find((v) => v.launchId === '40')).toMatchObject({ pass: false, reasons: ['red-flag:suffix'] });
    await run('40', C()); // final: not evaluated again
    expect(redFlags.mock.calls.filter(([l]) => l.id === '40')).toHaveLength(1);
  });

  it('the shadow-flagged lane takes red-flagged launches only; the real book and other lanes never do', async () => {
    const real = new FakeManager();
    const lanes = SHADOW_LANES.map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, flagged: l.flagged, obeyFlags: l.obeyFlags, manager: new FakeManager() }));
    const redFlags = vi.fn(async (l: LaunchLite) => (['50', '51', '52'].includes(l.id) ? ['red-flag:code'] : []));
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, redFlags },
      real as never, new Guards(3, () => {}), () => 'renounced', () => {}, () => {}, lanes as unknown as ShadowLane[],
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    await run('50', C()); // flagged, otherwise Safe
    await run('51', C({ lp: 'dev-held' })); // flagged, LP rule only
    await run('52', C({ mint: 'yes' })); // flagged and mintable: a proven no, even for the flagged lane
    await run('53', C({ lp: 'dev-held' })); // clean: the normal lanes, never the flagged one
    const by = (n: string) => lanes.find((l) => l.name === n)!.manager.opened.length;
    expect(real.opened).toEqual([]);
    expect(by('shadow-flagged')).toBe(2);
    expect([by('shadow-lp'), by('shadow-lp-fast'), by('shadow-open')]).toEqual([1, 1, 1]);
    await run('50', C()); // taken by the flagged lane: done
    expect(redFlags.mock.calls.filter(([l]) => l.id === '50')).toHaveLength(1);
  });
  it('flagsRealOnly: flags refuse the real book and shadow-lp-flags only; other lanes keep trading flagged launches', async () => {
    sim.result = { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 };
    const real = new FakeManager();
    const lanes = SHADOW_LANES.map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, flagged: l.flagged, obeyFlags: l.obeyFlags, manager: new FakeManager() }));
    const redFlags = vi.fn(async (l: LaunchLite) => (['60', '61', '62'].includes(l.id) ? ['red-flag:wallet'] : []));
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, redFlags, flagsRealOnly: true },
      real as never, new Guards(3, () => {}), () => 'renounced', () => {}, () => {}, lanes as unknown as ShadowLane[],
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    await run('60', C()); // flagged, otherwise Safe: the real book refuses, the lanes take it
    await run('61', C({ lp: 'dev-held' })); // flagged, LP rule only
    await run('62', C({ mint: 'yes' })); // flagged and mintable: still a proven no for everyone
    await run('63', C()); // clean and Safe: the real book enters
    const by = (n: string) => lanes.find((l) => l.name === n)!.manager.opened.length;
    expect(real.opened).toEqual(['safe']);
    expect([by('shadow-lp'), by('shadow-lp-fast'), by('shadow-be-trail'), by('shadow-flagged')]).toEqual([2, 2, 2, 2]);
    expect(by('shadow-open')).toBeGreaterThanOrEqual(1);
    expect(by('shadow-lp-flags')).toBe(0); // obeys the flags like the real book
  });
});

describe('Phase 4 risk rules', () => {
  it('risk reasons refuse the real book and shadow-lp-risk only; other lanes and clean launches are untouched', async () => {
    sim.result = { ok: true, qty: 10n, bnbBack: 99n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50, gasBuy: 1, gasSell: 1 };
    const real = new FakeManager();
    const lanes = SHADOW_LANES.filter((l) => !l.flagged && !l.sizeBnb && !l.obeyFlags).map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, obeyRisk: l.obeyRisk, manager: new FakeManager() }));
    const risk = vi.fn(async (l: LaunchLite) => (['70', '71'].includes(l.id) ? ['risk:bundled>=3'] : []));
    const verdicts: VerdictRecord[] = [];
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, risk },
      real as never, new Guards(3, () => {}), () => 'renounced', (v) => verdicts.push(v), () => {}, lanes as unknown as ShadowLane[],
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    await run('70', C()); // Safe but risky: the real book refuses
    await run('71', C({ lp: 'dev-held' })); // risky, LP rule only: lanes except shadow-lp-risk take it
    await run('72', C({ lp: 'dev-held' })); // clean: every lane takes it
    await run('73', C({ mint: 'yes' })); // a NEVER launch: the risk features are not even computed
    const by = (n: string) => lanes.find((l) => l.name === n)!.manager.opened.length;
    expect(real.opened).toEqual([]);
    expect(verdicts.find((v) => v.launchId === '70')).toMatchObject({ pass: false, reasons: ['risk:bundled>=3'] });
    expect([by('shadow-lp'), by('shadow-lp-fast'), by('shadow-open')]).toEqual([2, 2, 2]);
    expect(by('shadow-lp-risk')).toBe(1);
    expect(risk.mock.calls.some(([l]) => l.id === '73')).toBe(false);
  });
});

describe('restart: prior decisions', () => {
  it('never re-enters a launch an earlier run entered (real book or lane)', async () => {
    const t = setup();
    t.trader.seedPrior({
      verdicts: [{ launchId: '20', pass: true }, { launchId: '21', pass: false }],
      positions: [{ launchId: '21', profile: 'shadow-lp' }, { launchId: '21', profile: 'shadow-lp-fast' }, { launchId: '21', profile: 'shadow-open' }],
    });
    await t.run('20', C());
    await t.run('21', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual([]);
    expect(t.lanes.map((l) => l.manager.opened.length)).toEqual([0, 0, 0]);
    expect(t.verdicts.some((v) => v.launchId === '20')).toBe(false); // the pass verdict is not overwritten
  });

  it('keeps an earlier verdict when the launch is now too old, but records new launches', async () => {
    const t = setup();
    t.trader.seedPrior({ verdicts: [{ launchId: '22', pass: false }], positions: [] });
    const old = Date.now() - 3_600_000;
    t.trader.consider(L('22'), old, C({ lp: 'dev-held' }));
    t.trader.consider(L('23'), old, C({ lp: 'dev-held' }));
    await vi.waitFor(() => expect((t.trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    expect(t.verdicts.filter((v) => v.launchId === '22')).toEqual([]);
    expect(t.verdicts.find((v) => v.launchId === '23')?.reasons).toContain('too-old');
  });

  it('the fast lanes sell everything at 3x and leave no tail to get trapped (docs/exit-sweep.md)', () => {
    for (const name of ['shadow-lp-fast', 'shadow-flagged']) {
      const l = SHADOW_LANES.find((x) => x.name === name)!;
      expect(l.exits?.ladder).toEqual([{ multiple: 3, fraction: 1 }]);
      expect(l.exits?.maxHoldMin).toBe(10);
    }
  });

  it('break-even lanes: 0.002 BNB, half out at 1.015x / 2x, the rest trails 10%', () => {
    const be = SHADOW_LANES.find((x) => x.name === 'shadow-be-trail')!;
    const two = SHADOW_LANES.find((x) => x.name === 'shadow-2x-trail')!;
    expect(be.sizeBnb).toBe(0.002);
    expect(be.exits).toMatchObject({ ladder: [{ multiple: 1.015, fraction: 0.5 }], trailPct: 10, stopLossPct: 25 });
    expect(two.exits?.ladder).toEqual([{ multiple: 2, fraction: 0.5 }]);
  });
});

describe('sniper-bait gate (pool flow)', () => {
  const make = (flow: () => Promise<FlowVerdict | null>) => {
    const real = new FakeManager();
    const lanes = SHADOW_LANES.filter((l) => l.name === 'shadow-lp' || l.name === 'shadow-first-buyer').map((l) => ({ name: l.name, ignore: new Set(l.ignore), maxOpen: 30, manager: new FakeManager() }));
    const verdicts: VerdictRecord[] = [];
    const trader = new PaperTrader(
      {} as never,
      { wbnb: WBNB, router: '0x10ed43c718714eb63d5aa57b78b54704e256024e', sizeWei: 100n, maxAgeMs: 600_000, maxRunup: 3, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2500, flow, pullAfterBlocks: 35 },
      real as never,
      new Guards(3, () => {}),
      () => 'renounced',
      (v) => verdicts.push(v),
      () => {},
      lanes as unknown as ShadowLane[],
    );
    const run = async (id: string, c: LaunchCheck) => {
      trader.consider(L(id), Date.now(), c);
      await vi.waitFor(() => expect((trader as unknown as { inflight: Set<string> }).inflight.size).toBe(0));
    };
    return { real, lanes, verdicts, run };
  };

  it('enough independent buyers: the real book enters as before, no assumed pull', async () => {
    const t = make(async () => ({ reasons: [], independent: 3 }));
    await t.run('b1', C());
    expect(t.real.opened).toEqual(['safe']);
    expect(t.real.args[0]!.pullAfterBlocks).toBeUndefined();
  });

  it('we would be the first outside buyer: the real book skips; only the first-buyer lane enters, booked to be pulled', async () => {
    const t = make(async () => ({ reasons: ['few-buyers'], independent: 0 }));
    await t.run('b2', C());
    expect(t.real.opened).toEqual([]);
    expect(t.verdicts.at(-1)).toMatchObject({ pass: false, reasons: ['few-buyers'] });
    expect(t.lanes.map((l) => l.manager.opened)).toEqual([[], ['shadow-first-buyer']]);
    expect(t.lanes[1]!.manager.args[0]!.pullAfterBlocks).toBe(35);
  });

  it('some buyers but not enough: still skipped, and a lane entry there is not assumed pulled', async () => {
    const t = make(async () => ({ reasons: ['few-buyers'], independent: 2 }));
    await t.run('b3', C());
    expect(t.real.opened).toEqual([]);
    expect(t.lanes[1]!.manager.args[0]!.pullAfterBlocks).toBeUndefined();
  });

  it('a pool seeded by a learned bait wallet is final for everyone', async () => {
    const t = make(async () => ({ reasons: ['bait-seeded'], independent: 5 }));
    await t.run('b4', C({ lp: 'dev-held' }));
    expect(t.real.opened).toEqual([]);
    expect(t.lanes.map((l) => l.manager.opened)).toEqual([[], []]);
  });

  it('a failed flow read never lets the real book enter blind', async () => {
    const t = make(async () => null);
    await t.run('b5', C());
    expect(t.real.opened).toEqual([]);
    expect(t.verdicts.at(-1)).toMatchObject({ reasons: ['flow-unknown'] });
  });
});
