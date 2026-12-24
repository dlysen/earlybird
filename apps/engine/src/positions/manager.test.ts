import type { Address } from '@lh/shared';
import type { PublicClient } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { PositionManager, type Position, type Trade } from './manager';

// the sell re-simulation: always a clean round trip with 5% sell tax
vi.mock('../execution/paperSim', async (orig) => {
  const real = await orig<typeof import('../execution/paperSim')>();
  return {
    ...real,
    simulateRoundTrip: vi.fn(async () => ({ ok: true, qty: 1n, bnbBack: 1n, buyTaxBps: 0, sellTaxBps: 500, roundTripBps: 600, gasBuy: 1, gasSell: 1 })),
  };
});

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' as Address;
const TOKEN = '0x00000000000000000000000000000000000000aa' as Address; // < WBNB → token is token0
const PAIR = '0x00000000000000000000000000000000000000bb' as Address;
const E18 = 10n ** 18n;

function setup() {
  // flat pool: 1,000,000 tokens / 10 BNB, never moves
  const client = {
    // reserves + totalSupply for every open position
    multicall: vi.fn(async ({ contracts }: { contracts: unknown[] }) =>
      contracts.map((_, i) => (i % 2 === 0 ? { status: 'success', result: [1_000_000n * E18, 10n * E18, 0] } : { status: 'success', result: 1_000_000_000n * E18 })),
    ),
  } as unknown as PublicClient;
  const trades: Trade[] = [];
  const closed: Position[] = [];
  const m = new PositionManager(
    client,
    { ladder: [{ multiple: 2, fraction: 0.5 }], stopLossPct: 90, trailPct: 90, maxHoldMs: 3_600_000, router: WBNB, wbnb: WBNB, blockDropPct: 90, fromEntryPct: 95, maxSellTaxBps: 2000 },
    { onTrade: (_p, t) => trades.push(t), onUpdate: () => {}, onClose: (p) => closed.push(p), log: () => {} },
  );
  const p = m.openFrom(
    { launchId: 'l1', token: TOKEN, pair: PAIR, symbol: 'TST', profile: 'safe', sizeWei: E18 / 100n, entryQuote: 10n * E18, block: 1n },
    { ok: true, qty: 990n * E18, bnbBack: E18 / 101n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 100, gasBuy: 100_000, gasSell: 100_000 },
  );
  return { m, p, trades, closed };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('PositionManager.manualSell', () => {
  it('refuses an unknown position and a bad state', () => {
    const { m } = setup();
    expect(m.manualSell('nope', 50, false, 't')).toMatch(/no open position/);
  });

  it('partial manual sell re-simulates, fills next head and keeps the rest open', async () => {
    const { m, p, trades, closed } = setup();
    expect(m.manualSell(p.id, 50, false, 'test')).toBeNull();
    expect(m.manualSell(p.id, 50, false, 'test')).toMatch(/already in progress/); // re-sim in flight
    await tick();
    await m.onHead(2n);
    const sell = trades.find((t) => t.side === 'sell')!;
    expect(sell.reason).toBe('manual');
    expect(sell.qty).toBe((990n * E18) / 2n);
    expect(p.status).toBe('open');
    expect(p.qtyOpen).toBe((990n * E18) / 2n);
    expect(p.sellTaxBps).toBe(500); // taken from the re-sim
    expect(closed).toHaveLength(0);
  });

  it('100% manual sell closes the position', async () => {
    const { m, p, closed } = setup();
    m.manualSell(p.id, 100, false, 'test');
    await tick();
    await m.onHead(2n);
    expect(p.status).toBe('closed');
    expect(p.exitReason).toMatch(/^manual: manual 100% \(test\)/);
    expect(closed).toHaveLength(1);
  });

  it('emergency sells everything on the next head and beats a pending re-sim', async () => {
    const { m, p, trades } = setup();
    m.manualSell(p.id, 30, false, 'test'); // re-sim in flight
    expect(m.manualSell(p.id, 100, true, 'test')).toBeNull();
    await tick(); // re-sim resolves: must not replace the emergency
    await m.onHead(2n);
    const sells = trades.filter((t) => t.side === 'sell');
    expect(sells).toHaveLength(1);
    expect(sells[0]!.reason).toBe('emergency');
    expect(sells[0]!.qty).toBe(990n * E18);
    expect(p.status).toBe('closed');
  });
});

describe('LIVE exits', () => {
  function liveSetup(results: unknown[]) {
    const client = {
      multicall: vi.fn(async () => [
        { status: 'success', result: [1_000_000n * E18, 10n * E18, 0] },
        { status: 'success', result: 1_000_000_000n * E18 },
      ]),
    } as unknown as PublicClient;
    const trades: Trade[] = [];
    const sells: { amount: bigint; minOut: bigint; emergency: boolean }[] = [];
    const attempts: { attempt: number; fill: { ok: boolean } }[] = [];
    const seller = {
      sellSlippageBps: 2000,
      maxAttempts: 2,
      sell: vi.fn(async (a: { amount: bigint; minOut: bigint; emergency: boolean }) => (sells.push(a), results.shift())),
    };
    const m = new PositionManager(
      client,
      { ladder: [{ multiple: 2, fraction: 0.5 }], stopLossPct: 90, trailPct: 90, maxHoldMs: 3_600_000, router: WBNB, wbnb: WBNB, blockDropPct: 90, fromEntryPct: 95, maxSellTaxBps: 2000 },
      { onTrade: (_p, t) => trades.push(t), onUpdate: () => {}, onClose: () => {}, log: () => {}, onSellAttempt: (a) => attempts.push(a) },
      seller as never,
    );
    const p = m.openLive(
      { launchId: 'l1', token: TOKEN, pair: PAIR, symbol: 'TST', profile: 'safe', sizeWei: E18 / 100n, entryQuote: 10n * E18, block: 1n },
      { ok: true, hash: '0x01', block: 1n, gasUsed: 200_000n, gasPriceWei: 10n ** 9n, firstBuilder: 'b', inclusionMs: 300, tokensOut: 990n * E18, testBack: E18 / 10_000n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 50 },
      0n,
      1n,
    );
    return { m, p, trades, sells, seller, attempts };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('books cost net of the test-sell refund, with the entry tx', () => {
    const { p, trades } = liveSetup([]);
    expect(p.mode).toBe('LIVE');
    expect(p.costWei).toBe(E18 / 100n - E18 / 10_000n);
    expect(p.gasWei).toBe(200_000n * 10n ** 9n);
    expect(trades[0]).toMatchObject({ side: 'buy', txHash: '0x01' });
  });

  it('emergency sells everything on-chain with minOut 1 and books the real proceeds', async () => {
    const { m, p, trades, sells } = liveSetup([{ ok: true, hash: '0x02', block: 3n, gasUsed: 100_000n, gasPriceWei: 10n ** 9n, firstBuilder: 'b', inclusionMs: 200, amountOut: 9n * 10n ** 15n }]);
    m.manualSell(p.id, 100, true, 'test');
    await m.onHead(2n);
    await flush();
    expect(sells[0]).toMatchObject({ amount: 0n, minOut: 1n, emergency: true });
    expect(p.status).toBe('closed');
    expect(p.proceedsWei).toBe(9n * 10n ** 15n);
    expect(trades.at(-1)).toMatchObject({ side: 'sell', txHash: '0x02', reason: 'emergency' });
  });

  it('retries a failed sell, then marks TRAPPED after maxAttempts; every attempt is reported', async () => {
    const { m, p, sells, attempts } = liveSetup([
      { ok: false, stage: 'revert', error: 'reverted' },
      { ok: false, stage: 'revert', error: 'reverted' },
    ]);
    m.manualSell(p.id, 100, true, 'test');
    await m.onHead(2n);
    await flush();
    expect(p.status).toBe('open');
    await m.onHead(3n);
    await flush();
    expect(sells).toHaveLength(2);
    expect(p.status).toBe('trapped');
    expect(attempts.map((a) => [a.attempt, a.fill.ok])).toEqual([[1, false], [2, false]]);
  });

  it('a live position without a seller is never faked or trapped', async () => {
    const client = { multicall: vi.fn(async () => [{ status: 'success', result: [10n ** 24n, 10n ** 19n, 0] }, { status: 'success', result: 10n ** 27n }]) } as unknown as PublicClient;
    const logs: string[] = [];
    const m = new PositionManager(client, { ladder: [], stopLossPct: 90, trailPct: 90, maxHoldMs: 3_600_000, router: WBNB, wbnb: WBNB, blockDropPct: 90, fromEntryPct: 95, maxSellTaxBps: 2000 }, { onTrade: () => {}, onUpdate: () => {}, onClose: () => {}, log: (l) => logs.push(l) });
    const { p } = liveSetup([]);
    m.restore(p);
    m.manualSell(p.id, 100, true, 'test');
    await m.onHead(2n);
    expect(p.status).toBe('open');
    expect(logs.join('\n')).toMatch(/no live seller/);
  });
});

describe('PositionManager.revive (trapped-position recovery)', () => {
  it('sells what is left of a TRAPPED position and closes it with the proceeds', async () => {
    const { m, p, trades, closed } = setup();
    p.status = 'trapped'; // as if its sells had failed
    m['open'].delete(p.id);
    expect(m.revive({ ...p, status: 'open' }, 1n, 'x')).toMatch(/only a TRAPPED/);
    expect(m.revive(p, 500n * E18, 'token sells again')).toBeNull();
    expect(m.revive(p, 500n * E18, 'again')).toMatch(/only a TRAPPED|already open/);
    await tick();
    await m.onHead(2n);
    const sell = trades.find((t) => t.side === 'sell')!;
    expect(sell.qty).toBe(500n * E18); // the balance really left, not the stored qty
    expect(sell.detail).toMatch(/recovery: token sells again/);
    expect(p.status).toBe('closed');
    expect(p.proceedsWei).toBeGreaterThan(0n);
    expect(closed).toContain(p);
  });
});

describe('honest paper (sniper-bait pools)', () => {
  it('an entry as the first outside buyer is booked as an LP pull pullAfterBlocks later, at zero', async () => {
    const { m, trades, closed } = setup();
    await m.onHead(100n); // head known
    const q = m.openFrom(
      { launchId: 'l2', token: '0x00000000000000000000000000000000000000ab' as Address, pair: PAIR, symbol: 'BAIT', profile: 'shadow-first-buyer' as never, sizeWei: E18 / 100n, entryQuote: 10n * E18, block: 100n, pullAfterBlocks: 35 },
      { ok: true, qty: 990n * E18, bnbBack: E18 / 101n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 100, gasBuy: 100_000, gasSell: 100_000 },
    );
    expect(q.assumedPullAt).toBe(135n);
    await m.onHead(134n);
    expect(q.status).toBe('open');
    await m.onHead(135n);
    expect(q.status).toBe('closed');
    expect(q.proceedsWei).toBe(0n);
    expect(q.exitReason).toMatch(/LP pull assumed/);
    expect(trades.find((t) => t.positionId === q.id && t.side === 'sell')?.quoteWei).toBe(0n);
    expect(closed).toContain(q);
  });

  it('a normal paper entry is never assumed pulled', async () => {
    const { m, p } = setup();
    for (const b of [2n, 50n, 200n]) await m.onHead(b);
    expect(p.assumedPullAt).toBeUndefined();
    expect(p.status).toBe('open');
  });
});

describe('several positions in one token (one per lot: member buys at different times)', () => {
  const open2 = (m: PositionManager, member?: Address) =>
    m.openFrom(
      { launchId: 'l1', token: TOKEN, pair: PAIR, symbol: 'TST', profile: 'scout' as never, sizeWei: E18 / 100n, entryQuote: 10n * E18, block: 5n, ...(member && { member }) },
      { ok: true, qty: 500n * E18, bnbBack: E18 / 101n, buyTaxBps: 0, sellTaxBps: 0, roundTripBps: 100, gasBuy: 100_000, gasSell: 100_000 },
    );
  const MEMBER = '0x7d70faa7598b12ebf8ded77b44787cf22de3b029' as Address;

  it('keeps both open; a sell of one leaves the other untouched', async () => {
    const { m, p, trades } = setup();
    const q = open2(m, MEMBER);
    expect(m.openCount).toBe(2);
    expect(m.ownCount).toBe(1); // the member buy is not the bot's own
    expect(m.holds(TOKEN)).toBe(true);
    expect(q.member).toBe(MEMBER);
    expect(m.manualSell(q.id, 100, false, 'test')).toBeNull();
    await tick();
    await m.onHead(6n);
    const sells = trades.filter((t) => t.side === 'sell');
    expect(sells).toHaveLength(1);
    expect(sells[0]!.positionId).toBe(q.id);
    expect(q.status).toBe('closed');
    expect(p.status).toBe('open');
    expect(m.holds(TOKEN)).toBe(true);
    expect(m.holds(TOKEN, true)).toBe(true);
  });

  it('a token emergency (LP pulled) sells every position in it', async () => {
    const { m, p } = setup();
    const q = open2(m, MEMBER);
    m.flag(TOKEN, 'LP pulled');
    await m.onHead(6n); // decided
    await m.onHead(7n); // filled
    expect(p.status).toBe('closed');
    expect(q.status).toBe('closed');
    expect(m.holds(TOKEN)).toBe(false);
  });

  it('holds(token, own) ignores member positions', () => {
    const { m, p } = setup();
    open2(m, MEMBER);
    m['open'].delete(p.id);
    expect(m.holds(TOKEN)).toBe(true);
    expect(m.holds(TOKEN, true)).toBe(false);
  });
});
