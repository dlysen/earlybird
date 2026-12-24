import type { Address } from '@lh/shared';
import type { PublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuySim } from '../execution/live';
import type { Guards } from '../guards';
import type { LiveEntry } from '../strategy/trader';
import { PositionManager, type Position, type Trade } from '../positions/manager';
import { simulateRoundTrip } from '../execution/paperSim';
import { ScoutBuyer, type ScoutBuyConfig } from './buy';

// tests queue one-off sim results; drop any a test did not use, keep the default
const SIM_DEFAULT = vi.mocked(simulateRoundTrip).getMockImplementation();
afterEach(() => {
  vi.mocked(simulateRoundTrip).mockReset();
  if (SIM_DEFAULT) vi.mocked(simulateRoundTrip).mockImplementation(SIM_DEFAULT);
});
import type { ScoutRow } from './scout';

vi.mock('../execution/paperSim', async (orig) => {
  const real = await orig<typeof import('../execution/paperSim')>();
  return { ...real, simulateRoundTrip: vi.fn(async () => ({ ok: true, qty: 990n * 10n ** 18n, bnbBack: 1n, buyTaxBps: 0, sellTaxBps: 300, roundTripBps: 400, gasBuy: 1, gasSell: 1 })) };
});

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' as Address;
const TOKEN = '0x00000000000000000000000000000000000000aa' as Address; // < WBNB → token0
const PAIR = '0x00000000000000000000000000000000000000bb' as Address;
const E18 = 10n ** 18n;

const row = (o: Partial<ScoutRow> = {}): ScoutRow => ({
  chainId: 56, token: TOKEN, pair: PAIR, source: 'dexscreener', launchId: null, name: 'T', symbol: 'TST', pairCreatedAt: 0, status: 'passing',
  failedGate: null, failReason: null, failStreak: 0, rugged: false, score: 80, gates: [], links: null, liqUsd: 1, vol24Usd: 1, priceUsd: 1, mcapUsd: 1,
  holders: 1, autoBought: false, firstSeen: 0, checkedAt: 0, passedAt: 0, ...o,
});

/** Pool reserves the test can move: [token, BNB]. */
function setup(o: { live?: LiveEntry; row?: Partial<ScoutRow>; cfg?: Partial<ScoutBuyConfig>; block?: string | null; mode?: 'manual' | 'auto'; bnbUsd?: number; trapAfterFails?: number; resimMs?: number } = {}) {
  const reserves = { t: 1_000_000n * E18, q: 10n * E18 };
  const client = {
    readContract: vi.fn(async (a: { functionName: string }) => (a.functionName === 'decimals' ? 18 : [reserves.t, reserves.q, 0])),
    multicall: vi.fn(async () => [{ status: 'success', result: [reserves.t, reserves.q, 0] }, { status: 'success', result: 1_000_000_000n * E18 }]),
  } as unknown as PublicClient;
  const trades: Trade[] = [];
  const m = new PositionManager(
    client,
    { ladder: [{ multiple: 2, fraction: 0.5 }], stopLossPct: 40, trailPct: 30, maxHoldMs: Infinity, router: WBNB, wbnb: WBNB, blockDropPct: 90, fromEntryPct: 95, maxSellTaxBps: 2000, bnbUsd: () => o.bnbUsd ?? 600, trapAfterFails: o.trapAfterFails, reviveReopens: true, resimMs: o.resimMs },
    { onTrade: (_p: Position, t: Trade) => trades.push(t), onUpdate: () => {}, onClose: () => {}, log: () => {} },
  );
  let r = row(o.row);
  const scout = { get: () => r, checkNow: vi.fn(async () => r) };
  const spent: bigint[] = [];
  const guards = { entryBlock: vi.fn(() => o.block ?? null), onEntry: (s: bigint) => spent.push(s), refund: () => {} } as unknown as Guards;
  const cfg: ScoutBuyConfig = { router: WBNB, wbnb: WBNB, maxBnb: 0.01, maxBnbPerTrade: 0.1, maxOpen: 1, maxTaxBps: 500, needResearch: false, ...o.cfg };
  const buyer = new ScoutBuyer(client, cfg, scout, m, guards, () => o.live, () => o.mode ?? 'manual', () => {});
  return { buyer, m, trades, reserves, spent, setRow: (x: Partial<ScoutRow>) => (r = row({ ...r, ...x })) };
}

/** A LIVE entry stub: `pre` is what the exact-buy simulation answers. */
function liveStub(pre: BuySim) {
  const sent: { gas?: bigint }[] = [];
  const live = {
    active: () => true,
    sizeWei: 0n,
    tipWei: 0n,
    slippageBps: 1500,
    head: () => 100n,
    funds: () => null,
    onFail: () => {},
    simulateBuy: vi.fn(async () => pre),
    buy: vi.fn(async (a: { gas?: bigint }) => {
      sent.push(a);
      return { ok: true as const, hash: '0x01' as const, block: 101n, gasUsed: 1n, gasPriceWei: 1n, firstBuilder: 'x', inclusionMs: 1, tokensOut: 900n * E18 };
    }),
  } as unknown as LiveEntry;
  return { live, sent };
}

describe('ScoutBuyer LIVE pre-flight', () => {
  it('does not send (no gas spent) when the exact guarded buy reverts in simulation', async () => {
    const { live, sent } = liveStub({ ok: false, error: 'needs more than 1500000 gas', outOfGas: true });
    const s = setup({ live });
    const r = await s.buyer.buy(TOKEN, 0.005, 'manual', 'x');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/not sent \(no gas spent\).*needs more than/);
    expect(sent).toHaveLength(0);
    expect(s.spent).toHaveLength(0);
  });

  it("sends with the simulation's gas limit", async () => {
    const { live, sent } = liveStub({ ok: true, gasUsed: 557_000n, gas: 774_100n });
    const r = await setup({ live }).buyer.buy(TOKEN, 0.005, 'manual', 'x');
    expect(r.ok).toBe(true);
    expect(sent[0]!.gas).toBe(774_100n);
  });
});

describe('ScoutBuyer member buys', () => {
  const MEMBER = '0x7D70faa7598b12EbF8ded77B44787cF22dE3B029' as const;
  it('buys LIVE for that member only, with automatic exits even when Scout exits are manual', async () => {
    const { live, sent } = liveStub({ ok: true, gasUsed: 557_000n, gas: 774_100n });
    const s = setup({ live, mode: 'manual' });
    const r = await s.buyer.buy(TOKEN, 0.005, 'manual', 'member 0x7d70', MEMBER);
    expect(r.ok).toBe(true);
    expect(sent[0]).toMatchObject({ only: MEMBER });
    expect((live.simulateBuy as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ only: MEMBER });
    expect(s.m.list()[0]).toMatchObject({ exitMode: 'auto', mode: 'LIVE' });
  });

  it('refuses Failed tokens (Passing and Watching only)', async () => {
    const { live, sent } = liveStub({ ok: true, gasUsed: 1n, gas: 1n });
    const s = setup({ live, row: { status: 'failed', failedGate: 'trading', failReason: 'low volume' } });
    const r = await s.buyer.buy(TOKEN, 0.005, 'manual', 'member', MEMBER);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Passing and Watching tokens only/);
    expect(sent).toHaveLength(0);
  });

  it('opens its own position even while the bot or another member holds the token, outside the open cap', async () => {
    const { live } = liveStub({ ok: true, gasUsed: 1n, gas: 1n });
    const s = setup({ live, cfg: { maxOpen: 1 } });
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'admin')).ok).toBe(true); // the bot's own
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'admin')).message).toMatch(/already holding/); // the bot: still one
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'member 1', MEMBER)).ok).toBe(true);
    const OTHER = '0x1111111111111111111111111111111111111111' as const;
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'member 2', OTHER)).ok).toBe(true);
    const list = s.m.list();
    expect(list).toHaveLength(3);
    expect(list.filter((p) => p.member).map((p) => p.member)).toEqual([MEMBER.toLowerCase(), OTHER]);
    expect(s.m.ownCount).toBe(1);
  });

  it('never fills on paper', async () => {
    const s = setup({ mode: 'auto' });
    const r = await s.buyer.buy(TOKEN, 0.005, 'manual', 'member', MEMBER);
    expect(r).toEqual({ ok: false, message: 'member buys are LIVE only, and Scout is on paper now' });
    expect(s.m.list()).toHaveLength(0);
  });
});

describe('ScoutBuyer', () => {
  it('buys a passing token on paper and opens a scout position with the current exit mode', async () => {
    const { buyer, m, spent } = setup({ mode: 'auto' });
    const r = await buyer.buy(TOKEN, 0.005, 'manual', 'dashboard@test');
    expect(r.ok).toBe(true);
    const p = m.list()[0]!;
    expect(p).toMatchObject({ profile: 'scout', exitMode: 'auto', entryTrigger: 'manual', launchId: `scout:${TOKEN}` });
    expect(spent).toEqual([5n * 10n ** 15n]);
  });

  it('refuses: above the cap, not passing, already held, max open, guards', async () => {
    expect((await setup().buyer.buy(TOKEN, 0.02, 'manual', 'x')).message).toMatch(/above the Scout cap/);
    expect((await setup({ row: { status: 'failed', failedGate: 'pool', failReason: 'low' } }).buyer.buy(TOKEN, 0.005, 'auto', 'x')).message).toMatch(/not passing now \(pool: low\)/);
    expect((await setup({ row: { status: 'removed' } }).buyer.buy(TOKEN, 0.005, 'manual', 'x')).message).toMatch(/removed from Scout/);
    expect((await setup({ row: { status: 'failed', rugged: true } }).buyer.buy(TOKEN, 0.005, 'manual', 'x')).message).toMatch(/rugged/);
    const s = setup();
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'x')).ok).toBe(true);
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'x')).message).toMatch(/already holding/);
    expect((await setup({ block: 'kill switch' }).buyer.buy(TOKEN, 0.005, 'manual', 'x')).message).toBe('entries blocked: kill switch');
    expect(setup().buyer.precheck(undefined, 0.005)).toBe('not a Scout token');
  });

  it('a manual buy on a hunch: watching or failed tokens can be bought by hand', async () => {
    const w = setup({ row: { status: 'watching' } });
    expect((await w.buyer.buy(TOKEN, 0.005, 'manual', 'x')).ok).toBe(true);
    expect(w.m.list()[0]).toMatchObject({ entryTrigger: 'manual', decimals: 18 });
    expect((await setup({ row: { status: 'failed', failedGate: 'face' } }).buyer.buy(TOKEN, 0.005, 'manual', 'x')).ok).toBe(true);
    expect((await setup({ row: { status: 'watching' } }).buyer.buy(TOKEN, 0.005, 'auto', 'x')).ok).toBe(false);
  });

  it('auto-buy can require a "legit" research rating', async () => {
    const s = setup({ cfg: { needResearch: true }, row: { research: 'unclear' } as Partial<ScoutRow> });
    expect((await s.buyer.buy(TOKEN, 0.005, 'auto', 'scout-auto')).message).toMatch(/needs a "legit" research rating/);
    // a manual buy is the owner's call
    expect((await s.buyer.buy(TOKEN, 0.005, 'manual', 'x')).ok).toBe(true);
  });

  it('auto-buy waits for a green 4h candle; a manual buy still goes through', async () => {
    const red = { mode: 'closed' as const, openAt: 0, open: 2, close: 1.9, pct: -5, bullish: false, reason: null, at: 0 };
    const r = setup({ cfg: { candleMode: 'closed' }, row: { candle4h: red } as Partial<ScoutRow> });
    expect((await r.buyer.buy(TOKEN, 0.005, 'auto', 'scout-auto')).message).toMatch(/waiting for a green 4h candle \(red -5\.0%/);
    expect((await setup({ cfg: { candleMode: 'closed' } }).buyer.buy(TOKEN, 0.005, 'auto', 'scout-auto')).message).toMatch(/not checked yet/);
    expect((await r.buyer.buy(TOKEN, 0.005, 'manual', 'x')).ok).toBe(true);
    const green = setup({ cfg: { candleMode: 'closed' }, row: { candle4h: { ...red, close: 2.1, pct: 5, bullish: true } } as Partial<ScoutRow> });
    expect((await green.buyer.buy(TOKEN, 0.005, 'auto', 'scout-auto')).ok).toBe(true);
    // off: no timing check
    expect((await setup({ cfg: { candleMode: 'off' }, row: { candle4h: red } as Partial<ScoutRow> }).buyer.buy(TOKEN, 0.005, 'auto', 'x')).ok).toBe(true);
  });
});

describe('Scout exit modes', () => {
  it('manual exits skip the TP ladder; switching to auto runs it', async () => {
    const { buyer, m, trades, reserves } = setup({ mode: 'manual' });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    const p = m.list()[0]!;
    reserves.q = 30n * E18; // ~3x
    await m.onHead(2n);
    await m.onHead(3n);
    await new Promise((r) => setTimeout(r, 0));
    await m.onHead(4n);
    expect(p.lastMultiple).toBeGreaterThan(2);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(0);

    expect(m.setExitMode(p.id, 'auto')).toBeNull();
    await m.onHead(5n);
    await new Promise((r) => setTimeout(r, 0));
    await m.onHead(6n);
    expect(trades.find((t) => t.side === 'sell')?.reason).toBe('take-profit');
  });

  it('manual exits still run the emergency exit', async () => {
    const { buyer, m, trades, reserves } = setup({ mode: 'manual' });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    await m.onHead(2n);
    reserves.q = E18 / 10n; // pool drained 99%
    await m.onHead(3n);
    await m.onHead(4n);
    expect(trades.find((t) => t.side === 'sell')?.reason).toBe('emergency');
  });

  it('sell order at a % gain fires once, in manual mode, and sells its share', async () => {
    const { buyer, m, trades, reserves } = setup({ mode: 'manual' });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    const p = m.list()[0]!;
    expect(m.addSellOrder(p.id, { kind: 'gain', gainPct: 100, sellPct: 50 }, 'dash')).toBeNull();
    await m.onHead(2n);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(0);
    reserves.q = 30n * E18; // ~3x
    await m.onHead(3n);
    await new Promise((r) => setTimeout(r, 0));
    await m.onHead(4n);
    const sells = trades.filter((t) => t.side === 'sell');
    expect(sells).toHaveLength(1);
    expect(sells[0]!.reason).toBe('order');
    expect(p.qtyOpen).toBe(p.qty0 - p.qty0 / 2n);
    expect(p.sellOrders![0]).toMatchObject({ status: 'done' });
    await m.onHead(5n);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(1); // fires once
  });

  it('sell order: negative gain is a stop; time and price orders; cancel', async () => {
    const { buyer, m, trades, reserves } = setup({ mode: 'manual', bnbUsd: 600 });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    const p = m.list()[0]!;
    expect(m.addSellOrder(p.id, { kind: 'time', atMs: 1, sellPct: 100 }, 'dash')).toMatch(/already past/);
    expect(m.addSellOrder(p.id, { kind: 'time', atMs: Date.now() + 3_600_000, sellPct: 100 }, 'dash')).toBeNull();
    // pool price: 10 BNB / 1M tokens × $600 = $0.006 per token
    expect(m.addSellOrder(p.id, { kind: 'price', priceUsd: 0.01, dir: 'above', sellPct: 100 }, 'dash')).toBeNull();
    expect(m.addSellOrder(p.id, { kind: 'gain', gainPct: -30, sellPct: 100 }, 'dash')).toBeNull();
    const time = p.sellOrders![0]!;
    expect(m.cancelSellOrder(p.id, time.id)).toBeNull();
    expect(m.cancelSellOrder(p.id, time.id)).toMatch(/already cancelled/);
    await m.onHead(2n);
    expect(p.priceUsd).toBeCloseTo(0.006, 6);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(0);
    reserves.q = 6n * E18; // −40%: the stop fires before the price order
    await m.onHead(3n);
    await new Promise((r) => setTimeout(r, 0));
    await m.onHead(4n);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(1);
    expect(p.status).not.toBe('open');
    expect(p.sellOrders!.map((o) => o.status)).toEqual(['cancelled', 'active', 'done']);
  });

  it('one failed sell check does not trap a Scout position; three in a row do', async () => {
    const FAIL = { ok: false, stage: 'sell', error: 'TransferHelper: TRANSFER_FROM_FAILED' } as never;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const { buyer, m, trades } = setup({ mode: 'manual', trapAfterFails: 3, resimMs: -1 });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    const p = m.list()[0]!;
    const sim = vi.mocked(simulateRoundTrip);
    // a glitch between good checks: still open
    sim.mockResolvedValueOnce(FAIL);
    await m.onHead(2n);
    await tick();
    await m.onHead(3n);
    await tick();
    expect(p.status).toBe('open');
    // three failures in a row: TRAPPED
    sim.mockResolvedValueOnce(FAIL).mockResolvedValueOnce(FAIL).mockResolvedValueOnce(FAIL);
    for (const b of [4n, 5n, 6n]) {
      await m.onHead(b);
      await tick();
    }
    expect(p.status).toBe('trapped');
    expect(p.exitReason).toMatch(/3x in a row/);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(0);
  });

  it('recovery reopens a trapped Scout position instead of selling it', async () => {
    const FAIL = { ok: false, stage: 'sell', error: 'x' } as never;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const { buyer, m, trades } = setup({ mode: 'manual', resimMs: -1 });
    await buyer.buy(TOKEN, 0.01, 'manual', 'x');
    const p = m.list()[0]!;
    vi.mocked(simulateRoundTrip).mockResolvedValueOnce(FAIL);
    await m.onHead(2n);
    await tick();
    expect(p.status).toBe('trapped');
    expect(m.revive(p, p.qtyOpen, 'token sells again')).toBeNull();
    expect(p.status).toBe('open');
    expect(m.holds(TOKEN)).toBe(true);
    await m.onHead(3n);
    await tick();
    await m.onHead(4n);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(0); // the owner keeps it
  });

  it('setExitMode refuses an unknown position', () => {
    expect(setup().m.setExitMode('nope', 'auto')).toMatch(/no open position/);
  });
});
