import { describe, expect, it } from 'vitest';
import { evaluateGates, faceGate, holdersGate, lpGate, nextStatus, poolGate, scoutScore, sellableGate, tradingGate, ageGate, contractGate, type Gate, type ScoutInputs, type ScoutThresholds } from './gates';

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const T: ScoutThresholds = {
  minAgeH: 48, maxAgeD: 30, minLiqUsd: 20_000, minLiqOfPeak: 0.5, minLpSafeBps: 8000, minLockDays: 30, maxTaxBps: 500,
  minHolders: 300, maxTop10Bps: 3500, maxInsiderBps: 500, minVol24Usd: 10_000, minTxns24: 100, minBuyShare: 0.4, maxDrawdown: 0.85, removeAfter: 3,
};
const good = (o: Partial<ScoutInputs> = {}): ScoutInputs => ({
  now: NOW,
  pairCreatedAt: NOW - 72 * H,
  v2Wbnb: true,
  lp: { status: 'burned', burnedBps: 10_000, lockedBps: 0, unlockAt: null },
  liqUsd: 50_000,
  liqPeakUsd: 60_000,
  upgradeable: false,
  mint: 'no',
  owner: 'renounced',
  scan: null,
  sim: { ok: true, buyTaxBps: 0, sellTaxBps: 300 },
  limits: { transferOk: true, transferTaxBps: 0, bigSellOk: true, bigSellTaxBps: 300 },
  holders: { holders: 800, top10Bps: 2000, insiderBps: 100 },
  vol24Usd: 40_000,
  buys24: 300,
  sells24: 250,
  priceUsd: 0.5,
  priceMaxUsd: 1,
  redFlags: [],
  knownScam: false,
  links: { websites: ['https://a.io'], x: ['https://x.com/a'], telegram: [] },
  websiteUp: true,
  ...o,
});

describe('Scout gates', () => {
  it('all green on a healthy token', () => {
    const gs = evaluateGates(good(), T);
    expect(gs.map((g) => g.pass)).toEqual(Array(9).fill(true));
    expect(nextStatus(gs, { status: 'watching', failStreak: 0, rugged: false }, false, 3).status).toBe('passing');
  });

  it('age: younger than 48 h is pending, older than 30 d fails', () => {
    expect(ageGate(good({ pairCreatedAt: NOW - 47 * H }), T).pass).toBeNull();
    expect(ageGate(good({ pairCreatedAt: NOW - 48 * H }), T).pass).toBe(true);
    expect(ageGate(good({ pairCreatedAt: NOW - 31 * 24 * H }), T).pass).toBe(false);
  });

  it('pool: liquidity floor, share of peak, drained LP, wrong route', () => {
    expect(poolGate(good({ liqUsd: 19_999 }), T).pass).toBe(false);
    expect(poolGate(good({ liqUsd: 20_000, liqPeakUsd: 40_000 }), T).pass).toBe(true);
    expect(poolGate(good({ liqUsd: 25_000, liqPeakUsd: 60_000 }), T).reason).toMatch(/of its peak/);
    expect(poolGate(good({ lp: { status: 'drained', burnedBps: 0, lockedBps: 0, unlockAt: null } }), T).pass).toBe(false);
    expect(poolGate(good({ v2Wbnb: false }), T).pass).toBe(false);
  });

  it('lp: 80% burned or locked long enough', () => {
    expect(lpGate(good({ lp: { status: 'partly-locked', burnedBps: 7999, lockedBps: 0, unlockAt: null } }), T).pass).toBe(false);
    expect(lpGate(good({ lp: { status: 'locked', burnedBps: 0, lockedBps: 9000, unlockAt: NOW + 31 * 24 * H } }), T).pass).toBe(true);
    const short = lpGate(good({ lp: { status: 'locked', burnedBps: 0, lockedBps: 9000, unlockAt: NOW + 10 * 24 * H } }), T);
    expect(short.pass).toBe(false);
    expect(short.reason).toMatch(/lock ends/);
  });

  it('contract: proxy and mint fail; owned with powers fails', () => {
    expect(contractGate(good({ upgradeable: true })).pass).toBe(false);
    expect(contractGate(good({ mint: 'yes' })).pass).toBe(false);
    expect(contractGate(good({ owner: 'owned', scan: { codeSize: 1, powers: { blacklist: 1 }, selectors: 10, delegatecall: false, selfdestruct: false } })).reason).toMatch(/blacklist/);
    expect(contractGate(good({ owner: 'owned', scan: { codeSize: 1, powers: {}, selectors: 10, delegatecall: false, selfdestruct: false } })).pass).toBe(true);
  });

  it('sellable: tax limit at the edge, failed sell, size trap; RPC trouble is pending', () => {
    expect(sellableGate(good({ sim: { ok: true, buyTaxBps: 500, sellTaxBps: 500 } }), T).pass).toBe(true);
    expect(sellableGate(good({ sim: { ok: true, buyTaxBps: 0, sellTaxBps: 501 } }), T).pass).toBe(false);
    expect(sellableGate(good({ sim: { ok: false, stage: 'sell', error: 'TRANSFER_FAILED' } }), T).pass).toBe(false);
    expect(sellableGate(good({ sim: { ok: false, stage: 'rpc', error: 'timeout' } }), T).pass).toBeNull();
    expect(sellableGate(good({ limits: { transferOk: true, transferTaxBps: 0, bigSellOk: false, bigSellTaxBps: null } }), T).reason).toMatch(/larger sell/);
  });

  it("sellable: our executor's exact buy + test-sell must simulate too (when LIVE is configured)", () => {
    const sim = { ok: true as const, buyTaxBps: 200, sellTaxBps: 200 };
    const bad = sellableGate(good({ sim, exec: { ok: false, error: 'needs more than 1500000 gas' } }), T);
    expect(bad.pass).toBe(false);
    expect(bad.reason).toMatch(/our executor's buy \+ test-sell reverts: needs more than/);
    const ok = sellableGate(good({ sim, exec: { ok: true, gasUsed: 556_985 } }), T);
    expect(ok.pass).toBe(true);
    expect(ok.value).toMatch(/ · gas 557k$/);
    expect(sellableGate(good({ sim, exec: null }), T).pass).toBe(true); // no LIVE: the router sim decides
  });

  it('holders: GeckoTerminal counts are labelled GT', () => {
    expect(holdersGate(good({ holders: { holders: 36318, top10Bps: 670, insiderBps: 0, source: 'gecko' } }), T)).toMatchObject({ pass: true, value: expect.stringMatching(/^36318 · top10 .* · GT$/) });
    expect(holdersGate(good({ holders: { holders: 6035, top10Bps: 1167, insiderBps: 0, source: 'gecko+goplus' } }), T)).toMatchObject({ pass: true, value: '6035 · top10 11.7% · GT+GoPlus' });
    expect(holdersGate(good({ holders: { holders: 6035, top10Bps: 4900, insiderBps: 0, source: 'goplus' } }), T).pass).toBe(false);
    // count known, top-10 not yet: pending (shown), but too few holders still fails
    expect(holdersGate(good({ holders: { holders: 6036, top10Bps: null, insiderBps: 0, source: 'gecko' } }), T)).toMatchObject({ pass: null, value: '6036 · top10 unknown · GT' });
    expect(holdersGate(good({ holders: { holders: 20, top10Bps: null, insiderBps: 0, source: 'gecko' } }), T).pass).toBe(false);
  });

  it('holders: count, top-10 and insiders', () => {
    expect(holdersGate(good({ holders: null }), T).pass).toBeNull();
    expect(holdersGate(good({ holders: { holders: 299, top10Bps: 1000, insiderBps: 0 } }), T).pass).toBe(false);
    expect(holdersGate(good({ holders: { holders: 300, top10Bps: 3500, insiderBps: 500 } }), T).pass).toBe(true);
    expect(holdersGate(good({ holders: { holders: 300, top10Bps: 3501, insiderBps: 0 } }), T).pass).toBe(false);
    expect(holdersGate(good({ holders: { holders: 300, top10Bps: 100, insiderBps: 501 } }), T).pass).toBe(false);
  });

  it('trading: volume, trades, buy share, drawdown from the high', () => {
    expect(tradingGate(good({ vol24Usd: 9_999 }), T).pass).toBe(false);
    expect(tradingGate(good({ buys24: 50, sells24: 49 }), T).pass).toBe(false);
    expect(tradingGate(good({ buys24: 39, sells24: 61 }), T).reason).toMatch(/buys only 39%/);
    expect(tradingGate(good({ priceUsd: 0.14, priceMaxUsd: 1 }), T).pass).toBe(false);
    expect(tradingGate(good({ priceUsd: 0.16, priceMaxUsd: 1 }), T).pass).toBe(true);
  });

  it('face: never fails; missing or unreachable keeps the token watching', () => {
    const none = faceGate(good({ links: { websites: [], x: [], telegram: ['https://t.me/a'] } }));
    expect(none.pass).toBeNull();
    expect(none.reason).toMatch(/search by hand/);
    expect(faceGate(good({ links: { websites: [], x: ['https://x.com/a'], telegram: [] }, websiteUp: null })).pass).toBe(true);
    expect(faceGate(good({ websiteUp: false })).pass).toBe(true);
    expect(faceGate(good({ links: { websites: ['https://a.io'], x: [], telegram: [] }, websiteUp: false })).pass).toBeNull();
    expect(faceGate(good({ websiteUp: null })).pass).toBeNull();
    // all else green + no face = watching, not failed
    const gs = evaluateGates(good({ links: { websites: [], x: [], telegram: [] } }), T);
    expect(nextStatus(gs, { status: 'failed', failStreak: 2, rugged: false }, false, 3)).toMatchObject({ status: 'watching', failStreak: 0 });
  });

  it('face found by hand passes the gate, and the token can turn passing', () => {
    const faceManual = { url: 'https://x.com/proj', kind: 'x' as const, note: null, by: 'dashboard', at: NOW };
    const noLinks = { links: { websites: [], x: [], telegram: [] }, websiteUp: null };
    expect(faceGate(good({ ...noLinks, faceManual }))).toMatchObject({ pass: true, value: 'X (found by hand)' });
    expect(faceGate(good({ links: null, faceManual: { ...faceManual, kind: 'web', url: 'https://p.io' } }))).toMatchObject({ pass: true, value: 'web (found by hand)' });
    const gs = evaluateGates(good({ ...noLinks, faceManual }), T);
    expect(nextStatus(gs, { status: 'watching', failStreak: 0, rugged: false }, false, 3).status).toBe('passing');
    // other gates still fail the token
    expect(nextStatus(evaluateGates(good({ ...noLinks, faceManual, liqUsd: 1_000 }), T), { status: 'watching', failStreak: 0, rugged: false }, false, 3).status).toBe('failed');
  });
});

describe('Scout status', () => {
  const fail: Gate[] = [{ id: 'pool', pass: false, value: '$1k', reason: 'low' }];
  const pend: Gate[] = [{ id: 'holders', pass: null, value: 'indexing' }];
  const ok: Gate[] = [{ id: 'pool', pass: true, value: '$50k' }];

  it('watching → passing → failed → removed after 3 fails in a row', () => {
    let s = nextStatus(pend, { status: 'watching', failStreak: 0, rugged: false }, false, 3);
    expect(s.status).toBe('watching');
    s = nextStatus(ok, s, false, 3);
    expect(s.status).toBe('passing');
    s = nextStatus(fail, s, false, 3);
    expect(s).toMatchObject({ status: 'failed', failStreak: 1 });
    s = nextStatus(fail, s, false, 3);
    expect(s.status).toBe('failed');
    s = nextStatus(fail, s, false, 3);
    expect(s).toMatchObject({ status: 'removed', failStreak: 3 });
    // passing again brings it back
    expect(nextStatus(ok, s, false, 3).status).toBe('passing');
  });

  it('a rug is final', () => {
    const r = nextStatus(ok, { status: 'passing', failStreak: 0, rugged: false }, true, 3);
    expect(r).toMatchObject({ status: 'removed', rugged: true });
    expect(nextStatus(ok, r, false, 3).status).toBe('removed');
  });

  it('score: bounded, research moves it', () => {
    const base = { gates: evaluateGates(good(), T), verified: true, links: good().links, profile: true, boosted: true, lockDays: null, burnedBps: 10_000, holdersGrowth: 1, volTrend: 1 };
    expect(scoutScore({ ...base, research: 'legit' })).toBe(96); // no Telegram link
    expect(scoutScore({ ...base, links: { ...good().links!, telegram: ['https://t.me/a'] }, research: 'legit' })).toBe(100);
    expect(scoutScore({ ...base, research: 'avoid' })).toBeLessThan(scoutScore({ ...base, research: null }));
    expect(scoutScore({ ...base, gates: [], verified: false, links: null, profile: false, boosted: false, burnedBps: 0, holdersGrowth: 0, volTrend: 0, research: 'avoid' })).toBe(0);
  });
});
