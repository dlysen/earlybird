import { BSC } from '@lh/chain';
import type { Config, LaunchEvent } from '@lh/shared';
import { readFileSync } from 'node:fs';
import { encodeAbiParameters, encodeEventTopics, toFunctionSelector, toHex, type AbiEvent, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { ev } from './abis';
import { createDiscovery } from './index';
import { clAmounts, hookBitmap, hookNames, sumBinAmounts } from './infinity';
import { matchTradingCall } from './tradingEnabled';
import type { RawLog } from './types';

// ---------- helpers ----------

type Fixture = { name: string; source: string; note: string; logs: RawLog[] };
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), 'utf8')) as Fixture;

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BTCB = '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c';
const lc = (a: string) => a.toLowerCase();

/**
 * Independent oracle: sum of ERC-20 Transfers of `token` into `to` within the fixture's tx,
 * before `beforeLog` (the liquidity log). Later transfers are swaps, not liquidity: the V3
 * fixture's launch tx bundles six buys right after the add.
 */
function transferredTo(fx: Fixture, token: string, to: string, beforeLog = Infinity): bigint {
  return fx.logs
    .filter(
      (l) =>
        l.topics[0] === TRANSFER &&
        l.data !== '0x' &&
        Number(l.logIndex) < beforeLog &&
        lc(l.address) === lc(token) &&
        lc(`0x${l.topics[2]!.slice(26)}`) === lc(to),
    )
    .reduce((s, l) => s + BigInt(l.data), 0n);
}

/** logIndex of the log that produced a launch (last segment of its id). */
const launchLogIndex = (e: LaunchEvent) => Number(e.id.split(':').pop());

function stack(over: Partial<Config> = {}, readPair?: (pool: `0x${string}`) => Promise<[`0x${string}`, `0x${string}`]>) {
  const out: LaunchEvent[] = [];
  const cfg = { CHAIN_ID: 56, MIN_LIQUIDITY_BNB: 0, ...over } as Config;
  const http = {
    readContract: async ({ address, functionName }: { address: `0x${string}`; functionName: string }) => {
      if (!readPair) throw new Error('no reader');
      const [t0, t1] = await readPair(address);
      return functionName === 'token0' ? t0 : t1;
    },
  } as unknown as PublicClient;
  const s = createDiscovery(cfg, BSC, http, (e) => out.push(e), () => {}, () => {});
  s.quotes.bnbUsd = 600;
  return { ...s, out, feed: (logs: RawLog[]) => logs.forEach((l) => s.discovery.ingest(l, 0n)) };
}

let seq = 0;
/** Synthetic log for paths with no on-chain example yet (encoded from the same ABI the decoder uses). */
function synth(address: string, event: AbiEvent, args: Record<string, unknown>): RawLog {
  const topics = encodeEventTopics({ abi: [event], eventName: event.name, args } as never) as Hex[];
  const data = encodeAbiParameters(
    event.inputs.filter((i) => !i.indexed),
    event.inputs.filter((i) => !i.indexed).map((i) => args[i.name!]),
  );
  seq++;
  return {
    address: address as `0x${string}`,
    topics,
    data,
    blockNumber: toHex(1000n + BigInt(seq)),
    transactionHash: toHex(BigInt(seq), { size: 32 }),
    logIndex: toHex(seq),
  };
}

/** A V2 PairCreated + first Mint for `token` against WBNB (synthetic). */
function v2Launch(token: `0x${string}`, wbnbAmount: bigint): RawLog[] {
  const pair = toHex(BigInt(token) ^ 0xabcdn, { size: 20 });
  const tokenIs0 = BigInt(token) < BigInt(BSC.WBNB);
  const [token0, token1] = tokenIs0 ? [token, BSC.WBNB] : [BSC.WBNB, token];
  return [
    synth(BSC.pancakeV2.factory, ev.v2PairCreated, { token0, token1, pair, allPairsLength: 1n }),
    synth(pair, ev.v2Mint, {
      sender: BSC.pancakeV2.router,
      amount0: tokenIs0 ? 10n ** 24n : wbnbAmount,
      amount1: tokenIs0 ? wbnbAmount : 10n ** 24n,
    }),
  ];
}

// ---------- recorded mainnet fixtures ----------

describe('recorded mainnet fixtures', () => {
  it('v2: PairCreated + first Mint → one launch; quote amount equals the WBNB sent to the pair', () => {
    const fx = fixture('v2-pair-and-mint');
    const s = stack();
    s.feed(fx.logs);
    expect(s.out).toHaveLength(1);
    const e = s.out[0]!;
    expect(e.source).toBe('v2');
    expect(lc(e.quote)).toBe(lc(BSC.WBNB));
    expect(e.liquidityQuote).toBe(transferredTo(fx, BSC.WBNB, e.pool, launchLogIndex(e)));
    expect(e.liquidityQuote! > 0n).toBe(true);
    expect(e.id).toMatch(/^56:v2:0x[0-9a-f]{64}:\d+$/);
  });

  it('v3: PoolCreated → Initialize → Mint; single-sided add is flagged and fires', () => {
    const fx = fixture('v3-pool-init-mint');
    const s = stack();
    s.feed(fx.logs);
    expect(s.out).toHaveLength(1);
    const e = s.out[0]!;
    expect(e.source).toBe('v3');
    expect(e.liquidityQuote).toBe(transferredTo(fx, e.quote, e.pool, launchLogIndex(e)));
    expect(e.liquidityQuote).toBe(0n);
    expect(e.notes).toEqual(['fee=100', 'single-sided']);
    // Same tx, after the add: quote flowing in from bundled buys (a Phase 4 risk signal).
    expect(transferredTo(fx, e.quote, e.pool) > 0n).toBe(true);
  });

  it('infinity-cl: Initialize + ModifyLiquidity → launch; float amount math within 1e-6 of the Vault transfer', () => {
    const fx = fixture('infinity-cl-init-modify');
    const s = stack();
    s.feed(fx.logs);
    expect(s.out).toHaveLength(1);
    const e = s.out[0]!;
    expect(e.source).toBe('infinity-cl');
    expect(e.pool).toMatch(/^0x[0-9a-f]{64}$/); // PoolId
    // Infinity flash accounting: the settle transfer into the Vault comes AFTER ModifyLiquidity.
    const actual = transferredTo(fx, e.quote, BSC.infinity.vault!);
    expect(actual > 0n).toBe(true);
    expect(Math.abs(Number(e.liquidityQuote! - actual)) / Number(actual)).toBeLessThan(1e-6);
    expect(e.notes?.[0]).toMatch(/^fee=\d+$/);
  });

  it('four.meme: TokenCreate is remembered; that token’s later pool launch becomes fourmeme-grad', () => {
    const fx = fixture('fourmeme-token-create');
    const s = stack();
    s.feed(fx.logs);
    expect(s.sources.fourmeme.created).toBe(1);
    expect(s.out).toHaveLength(0);
    const create = fx.logs.find((l) => l.topics[0] === encodeEventTopics({ abi: [ev.fmTokenCreate] })[0])!;
    const token = `0x${create.data.slice(2 + 64 + 24, 2 + 128)}` as `0x${string}`;
    s.feed(v2Launch(token, 18n * 10n ** 18n));
    expect(s.out).toHaveLength(1);
    expect(s.out[0]!.source).toBe('fourmeme-grad');
    expect(s.out[0]!.notes).toContain('via=v2');
    expect(s.out[0]!.notes).not.toContain('fourmeme-suffix-unconfirmed');
  });

  it('flap: LaunchedToDEX with an unseen quote reads the pool and drops the BTCB-quoted graduation', async () => {
    const fx = fixture('flap-launched-to-dex');
    // Oracle: the non-token asset transferred into the pool in this tx.
    const s = stack({}, async () => ['0xaE086D2EFBB7316974d4B79172DBA62562267777', BTCB]);
    s.feed(fx.logs);
    await new Promise((r) => setTimeout(r, 0));
    expect(s.sources.flap.lateResolved).toBe(1);
    expect(s.out).toHaveLength(0);
    expect(s.discovery.skips['exotic-quote']).toBe(1);
  });

  it('flap: the same graduation with a WBNB pool is emitted, quote read from the pool', async () => {
    const fx = fixture('flap-launched-to-dex');
    const s = stack({}, async () => [BSC.WBNB, '0xaE086D2EFBB7316974d4B79172DBA62562267777']);
    s.feed(fx.logs);
    await new Promise((r) => setTimeout(r, 0));
    expect(s.out).toHaveLength(1);
    expect(s.out[0]!.source).toBe('flap-grad');
    expect(lc(s.out[0]!.quote)).toBe(lc(BSC.WBNB));
    expect(s.out[0]!.notes).toContain('quote-read-from-pool');
  });

  it('flap: TokenCreated is remembered; that token’s pool launch is relabelled flap-grad', () => {
    const fx = fixture('flap-token-created');
    const s = stack();
    s.feed(fx.logs);
    expect(s.sources.flap.created).toBe(1);
    const created = fx.logs.find((l) => l.topics[0] === encodeEventTopics({ abi: [ev.flTokenCreated] })[0])!;
    const token = `0x${created.data.slice(2 + 64 * 3 + 24, 2 + 64 * 4)}` as `0x${string}`;
    s.feed(v2Launch(token, 5n * 10n ** 18n));
    expect(s.out[0]?.source).toBe('flap-grad');
    expect(s.out[0]?.notes).toContain('via=v2');
  });
});

// ---------- synthetic: paths with no on-chain example during Phase 2 ----------

describe('synthetic logs', () => {
  it('four.meme suffix fallback marks unconfirmed launches', () => {
    const s = stack();
    s.feed(v2Launch('0x111111111111111111111111111111111111ffff', 10n ** 19n));
    expect(s.out[0]?.source).toBe('fourmeme-grad');
    expect(s.out[0]?.notes).toContain('fourmeme-suffix-unconfirmed');
  });

  it('four.meme suffix fallback still faces the min-liquidity gate', () => {
    const s = stack({ MIN_LIQUIDITY_BNB: 3 });
    s.feed(v2Launch('0x333333333333333333333333333333333333ffff', 4n * 10n ** 16n)); // 0.04 BNB
    expect(s.out).toHaveLength(0);
    expect(s.discovery.skips['min-liquidity']).toBe(1);
  });

  it('infinity-bin: Initialize + Mint → launch with packed amounts summed (x low 128, y high 128)', () => {
    const s = stack();
    const id = toHex(7n, { size: 32 });
    const token = '0x2222222222222222222222222222222222222222';
    s.feed([
      synth(BSC.infinity.binPoolManager!, ev.binInitialize, {
        id, currency0: '0x0000000000000000000000000000000000000000', currency1: token,
        hooks: '0x0000000000000000000000000000000000000000', fee: 2500, parameters: toHex(0n, { size: 32 }), activeId: 8388608,
      }),
      synth(BSC.infinity.binPoolManager!, ev.binMint, {
        id, sender: '0x3333333333333333333333333333333333333333', ids: [1n, 2n], salt: toHex(0n, { size: 32 }),
        amounts: [toHex((5n << 128n) | 3n * 10n ** 18n, { size: 32 }), toHex((7n << 128n) | 2n * 10n ** 18n, { size: 32 })],
        compositionFeeAmount: toHex(0n, { size: 32 }), feeAmountToProtocol: toHex(0n, { size: 32 }),
      }),
    ]);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]!.source).toBe('infinity-bin');
    expect(s.out[0]!.liquidityQuote).toBe(5n * 10n ** 18n); // native BNB is currency0 → x side
    expect(s.out[0]!.notes).toContain('bin-decode-unconfirmed');
  });

  it('infinity-cl: a swap hook and a >=10% fee are surfaced as notes', () => {
    const s = stack();
    const id = toHex(9n, { size: 32 });
    const hooks = '0x4444444444444444444444444444444444444444';
    const bits = (1 << 6) | (1 << 10); // beforeSwap + beforeSwapReturnsDelta
    s.feed([
      synth(BSC.infinity.clPoolManager!, ev.clInitialize, {
        id, currency0: BSC.USDT, currency1: '0x5555555555555555555555555555555555555555', hooks,
        fee: 984613, parameters: toHex(BigInt(bits) | (10n << 16n), { size: 32 }), sqrtPriceX96: 2n ** 96n, tick: 0,
      }),
      synth(BSC.infinity.clPoolManager!, ev.clModifyLiquidity, {
        id, sender: hooks, tickLower: -600, tickUpper: 600, liquidityDelta: 10n ** 21n, salt: toHex(0n, { size: 32 }),
      }),
    ]);
    const n = s.out[0]!.notes!;
    expect(n).toEqual(expect.arrayContaining(['hook:beforeSwap', 'hook:beforeSwapReturnsDelta', 'fee>=10%', `hooks=${hooks}`]));
    expect(lc(s.out[0]!.hooks!)).toBe(hooks);
  });
});

// ---------- gates ----------

describe('gates', () => {
  it('min liquidity: 2 BNB is skipped at a 3 BNB gate, 4 BNB passes', () => {
    const s = stack({ MIN_LIQUIDITY_BNB: 3 });
    s.feed(v2Launch('0x6666666666666666666666666666666666666666', 2n * 10n ** 18n));
    s.feed(v2Launch('0x7777777777777777777777777777777777777770', 4n * 10n ** 18n));
    expect(s.discovery.skips['min-liquidity']).toBe(1);
    expect(s.out).toHaveLength(1);
  });

  it('USD quotes are converted with the BNB price', () => {
    const s = stack({ MIN_LIQUIDITY_BNB: 3 });
    s.quotes.bnbUsd = 600;
    expect(s.quotes.toBnb(BSC.USDT, 1800n * 10n ** 18n)).toBeCloseTo(3, 9);
  });

  it('dedup: a token launches once per class (first liquid pool wins)', () => {
    const s = stack();
    const t = '0x8888888888888888888888888888888888888888';
    s.feed(v2Launch(t, 10n ** 19n));
    s.feed(v2Launch(t, 10n ** 19n));
    expect(s.out).toHaveLength(1);
    expect(s.discovery.skips.dup).toBe(1);
  });

  it('removed (reorged) logs are ignored', () => {
    const s = stack();
    const [created, mint] = v2Launch('0x9999999999999999999999999999999999999999', 10n ** 19n);
    s.feed([created!, { ...mint!, removed: true }]);
    expect(s.out).toHaveLength(0);
    expect(s.discovery.skips.removed).toBe(1);
  });

  it('pairs from other V2 forks (same topic, other factory) are ignored', () => {
    const s = stack();
    const [created, mint] = v2Launch('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 10n ** 19n);
    s.feed([{ ...created!, address: '0x000000000000000000000000000000000000fork' as never }, mint!]);
    expect(s.out).toHaveLength(0);
  });
});

// ---------- pure helpers ----------

describe('helpers', () => {
  it('matchTradingCall: no-arg selectors, bool(true) only, exact calldata length', () => {
    const tx = (input: string) => ({ hash: '0x01' as Hex, to: '0x1111111111111111111111111111111111111111' as const, input: input as Hex });
    const enable = toFunctionSelector('enableTrading()');
    const set = toFunctionSelector('setTradingEnabled(bool)').slice(2);
    expect(matchTradingCall(tx(enable))).toBe('enableTrading()');
    expect(matchTradingCall(tx(toFunctionSelector('openTrading()')))).toBe('openTrading()');
    const setTrue = `0x${set}${'0'.repeat(63)}1`;
    const setFalse = `0x${set}${'0'.repeat(64)}`;
    expect(matchTradingCall(tx(setTrue))).toBe('setTradingEnabled(bool)');
    expect(matchTradingCall(tx(setFalse))).toBeUndefined();
    expect(matchTradingCall(tx(`${enable}00`))).toBeUndefined();
    expect(matchTradingCall({ ...tx(enable), to: null })).toBeUndefined();
  });

  it('clAmounts: below range → all token0, above → all token1, in range → both', () => {
    const [a0, a1] = clAmounts(10n ** 18n, 1, -100, 100);
    expect(a0).toBeGreaterThan(0);
    expect(a1).toBeGreaterThan(0);
    expect(clAmounts(10n ** 18n, 0.5, -100, 100)[1]).toBe(0);
    expect(clAmounts(10n ** 18n, 2, -100, 100)[0]).toBe(0);
  });

  it('hook bitmap is the low 16 bits of parameters', () => {
    expect(hookBitmap(toHex((10n << 16n) | 0b1100_0000n, { size: 32 }))).toBe(0b1100_0000);
    expect(hookNames(0b1100_0000)).toEqual(['beforeSwap', 'afterSwap']);
  });

  it('sumBinAmounts splits packed bytes32', () => {
    expect(sumBinAmounts([toHex((2n << 128n) | 1n, { size: 32 })])).toEqual([1n, 2n]);
  });
});
