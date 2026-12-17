import { describe, expect, it } from 'vitest';
import { toFunctionSelector, type Hex } from 'viem';
import { riskReasons, riskScore } from './features';
import { holderFeatures, type Transfer } from './holders';
import { scanBytecode } from './static';
import { riskRow } from '../sinks/db';

const sel = (s: string) => toFunctionSelector(`function ${s}`).slice(2);
/** A dispatcher-like body: PUSH4 <selector> per function, a PUSH32 hiding a "selector", then opcodes. */
const code = (fns: string[], tail = ''): Hex =>
  `0x${fns.map((f) => `63${sel(f)}`).join('')}7f${'63'.padEnd(64, '0')}${tail}00` as Hex;

describe('static bytecode scan', () => {
  it('finds owner powers from PUSH4 selectors and skips push data', () => {
    const s = scanBytecode(code(['blacklist(address,bool)', 'setFee(uint256)', 'pause()', 'owner()', 'transfer(address,uint256)'], 'f4'))!;
    expect(s.powers).toEqual({ blacklist: 1, fee: 1, pause: 1, ownable: 1 });
    expect(s.delegatecall).toBe(true);
    expect(s.selfdestruct).toBe(false);
    expect(s.selectors).toBe(5);
  });
  it('owner holder-lock functions (the 2026-12-06 "Token is frozen" template) are a freeze power and a holder-lock mark', () => {
    const s = scanBytecode(code(['setLock(address,uint256)', 'batchSetLock(address[],uint256)', 'removeLock(address)', 'freezeUntil(address)', 'owner()']))!;
    expect(s.powers).toEqual({ freeze: 4, ownable: 1 });
    expect(riskScore({ holders: null, scan: s, limits: null }).marks).toEqual(['holder-lock', 'no-renounce']);
  });
  it('a selector inside PUSH32 data or a missing code is not a power', () => {
    expect(scanBytecode(`0x7f${sel('pause()').padEnd(64, '0')}00` as Hex)!.powers).toEqual({});
    expect(scanBytecode('0x')).toBeNull();
  });
});

const T = '0x00000000000000000000000000000000000000aa';
const POOL = '0x00000000000000000000000000000000000000bb';
const ZERO = '0x0000000000000000000000000000000000000000';
const DEV = '0x00000000000000000000000000000000000000d1';
const w = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const tx = (block: number, from: string, to: string, value: number): Transfer => ({ block, from, to, value: BigInt(value) });

describe('holders at entry', () => {
  // supply 1000: dev mints, gives 100 to an early wallet, adds 800 to the pool at block 10;
  // 3 wallets buy in block 10 (bundled), one more in block 12, one sells at block 13
  const logs = [
    tx(5, ZERO, DEV, 1000),
    tx(6, DEV, w(1), 100),
    tx(10, DEV, POOL, 800),
    tx(10, POOL, w(2), 50),
    tx(10, POOL, w(3), 40),
    tx(10, POOL, w(4), 30),
    tx(12, POOL, w(5), 20),
    tx(13, w(4), POOL, 30),
    tx(20, POOL, w(6), 500), // after the entry block: ignored
  ];
  it('computes bundled buyers, early holders, insiders and top shares', () => {
    const h = holderFeatures(logs, { token: T, pool: POOL, atBlock: 15, insiders: [DEV] });
    expect(h).toMatchObject({ liqBlock: 10, ageBlocks: 5, sameBlockBuyers: 3, sameBlockBuyBps: 1200, first3Buyers: 4, buys: 4, sells: 1, partial: false });
    expect(h.earlyHolders).toBe(2); // dev + w1 held before the LP add
    expect(h.earlyBps).toBe(2000); // dev 100 + w1 100 of 1000
    expect(h.insiderBps).toBe(1000);
    expect(h.top1Bps).toBe(1000);
    expect(h.top10Bps).toBe(3100); // 100+100+50+40+20; w4 sold out
    expect(h.holders).toBe(5);
    expect(h.poolBps).toBe(6900);
  });
  it('no mint in the window = partial', () => {
    expect(holderFeatures(logs.slice(1), { token: T, pool: POOL, atBlock: 15, supply: 1000n }).partial).toBe(true);
  });
});

describe('risk score', () => {
  it('marks and score; only RISK_RULES marks become reasons', () => {
    const r = riskScore({
      holders: { sameBlockBuyers: 4, top10Bps: 6000, top1Bps: 100, insiderBps: 0, earlyBps: 0 } as never,
      scan: { powers: { blacklist: 1, ownable: 1, renounce: 1 }, delegatecall: false, selfdestruct: false } as never,
      limits: { bigSellOk: false, transferOk: true, transferTaxBps: 0, bigBuyOk: true, bigSellTaxBps: null } as never,
    });
    expect(r.marks.sort()).toEqual(['big-sell-fail', 'blacklist', 'bundled>=3', 'top10>50']);
    expect(r.score).toBe(0);
    expect(riskReasons(r.marks, new Set(['bundled>=3']))).toEqual(['risk:bundled>=3']);
    expect(riskScore({ holders: null, scan: null, limits: null })).toEqual({ score: 100, marks: [] });
    const h = (o: object) => riskScore({ holders: { sells: 0, first3Buyers: 0, ageBlocks: 2, ...o } as never, scan: null, limits: null }).marks;
    expect(h({ sells: 1 })).toEqual(['early-sells']);
    expect(h({ first3Buyers: 3 })).toEqual(['first3>=3']);
    expect(h({ ageBlocks: 10 })).toEqual(['late-entry']);
    expect(h({ ageBlocks: null })).toEqual([]);
  });
});

describe('risk_features row', () => {
  it('serializes when the origin trace carries bigints (createBlock)', () => {
    const origin = { creator: '0x1', launcher: null, lpAdder: '0x2', funder: null, createBlock: 123n, funderNote: null };
    const row = riskRow({ launchId: 'l', token: '0xAB', atBlock: 5, holders: null, scan: null, limits: null, origin: origin as never, score: 100, marks: [], latencyMs: 3, errors: [] }, 'live');
    expect(() => JSON.stringify(row.features)).not.toThrow();
    expect(row.features).toMatchObject({ origin: { creator: '0x1', lpAdder: '0x2' } });
    expect(row.token).toBe('0xab');
  });
});
