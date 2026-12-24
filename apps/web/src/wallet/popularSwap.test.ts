import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { USDT, WBNB, callFor, planOf, routesFor, v3Path, type Quote } from './popularSwap';

const SOL = '0x570A5D26f7765Ecb712C0924E4De545B89fD43dF' as Address;

describe('popular swap plans', () => {
  it('buy with USDT or BNB: fee from the input; sell: fee from the output', () => {
    expect(planOf({ side: 'buy', token: SOL, base: 'USDT', amountIn: 1n })).toEqual({ fn: 'buy', tokenIn: USDT, tokenOut: SOL, payNative: false, receiveNative: false });
    expect(planOf({ side: 'buy', token: SOL, base: 'BNB', amountIn: 1n })).toMatchObject({ fn: 'buy', tokenIn: WBNB, payNative: true });
    expect(planOf({ side: 'sell', token: SOL, base: 'BNB', amountIn: 1n })).toEqual({ fn: 'sell', tokenIn: SOL, tokenOut: WBNB, payNative: false, receiveNative: true });
  });

  it('the BNB row: buying BNB is a contract sell, selling BNB a contract buy (fee in BNB both ways)', () => {
    expect(planOf({ side: 'buy', token: WBNB, base: 'USDT', amountIn: 1n })).toEqual({ fn: 'sell', tokenIn: USDT, tokenOut: WBNB, payNative: false, receiveNative: true });
    expect(planOf({ side: 'sell', token: WBNB, base: 'BNB', amountIn: 1n })).toEqual({ fn: 'buy', tokenIn: WBNB, tokenOut: USDT, payNative: true, receiveNative: false });
  });

  it('routes: V2 and every V3 tier, direct and through the other base (base hop at 100)', () => {
    const r = routesFor(USDT, SOL);
    expect(r.filter((x) => x.kind === 'v2')).toHaveLength(2);
    expect(r.filter((x) => x.kind === 'v3')).toHaveLength(7);
    expect(r).toContainEqual({ kind: 'v3', tokens: [USDT, WBNB, SOL], fees: [100, 500] });
    expect(routesFor(SOL, USDT)).toContainEqual({ kind: 'v3', tokens: [SOL, WBNB, USDT], fees: [500, 100] });
    expect(routesFor(USDT, WBNB).every((x) => x.tokens.length === 2)).toBe(true); // no middle hop between the bases
  });

  it('packs a V3 path as token, fee, token', () => {
    const p = v3Path({ kind: 'v3', tokens: [USDT, WBNB, SOL], fees: [100, 500] });
    expect((p.length - 2) / 2).toBe(20 + 3 + 20 + 3 + 20);
    expect(p.slice(2, 42).toLowerCase()).toBe(USDT.slice(2).toLowerCase());
    expect(p.slice(42, 48)).toBe('000064');
  });

  it('call: minOut after slippage, BNB value only when paying BNB', () => {
    const q: Quote = { plan: planOf({ side: 'buy', token: SOL, base: 'BNB', amountIn: 10n }), route: { kind: 'v2', tokens: [WBNB, SOL] }, out: 1000n, fee: 0n, feeIn: 'input' };
    const c = callFor(q, 10n ** 18n, 100, 99n);
    expect(c).toMatchObject({ functionName: 'buyV2', value: 10n ** 18n, minOut: 990n });
    const s: Quote = { ...q, plan: planOf({ side: 'sell', token: SOL, base: 'BNB', amountIn: 10n }), route: { kind: 'v3', tokens: [SOL, WBNB], fees: [500] } };
    const d = callFor(s, 5n, 50, 99n);
    expect(d.functionName).toBe('sellV3');
    expect(d.value).toBe(0n);
    expect(d.args[4]).toBe(true);
  });
});
