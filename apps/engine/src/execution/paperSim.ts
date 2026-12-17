/**
 * Paper fills (Phase 5): what a buy and a full sell would do right now, simulated on our node with
 * `eth_simulateV1` through the official PancakeSwap V2 router. One request, one simulated block:
 *
 *   getAmountsOut(size)          expected tokens with no tax
 *   swapExactETHForTokens…FoT    the buy (from a throwaway address given a BNB balance)
 *   balanceOf(sim)               tokens actually received → buy tax
 *   approve(router)
 *   getAmountsOut(qty)           expected WBNB for selling all, no tax
 *   swapExactTokensForTokens…FoT the sell, to WBNB
 *   WBNB.balanceOf(sim)          WBNB actually received → sell tax
 *
 * A honeypot fails at the sell (or the approve/transfer). Gas comes from the simulated calls.
 * Fill = state at `latest`: assumes nobody else trades before inclusion (slightly optimistic).
 */
import type { Address, Hex } from '@lh/shared';
import { decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, toHex, type PublicClient } from 'viem';

const ROUTER_ABI = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);
const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
const MAX = (1n << 256n) - 1n;

export type SimStage = 'quote' | 'buy' | 'balance' | 'approve' | 'sell' | 'rpc';

export type RoundTrip =
  | {
      ok: true;
      qty: bigint; // tokens received for `sizeWei`
      bnbBack: bigint; // WBNB received selling all of `qty` right after
      buyTaxBps: number;
      sellTaxBps: number;
      roundTripBps: number; // 1 - bnbBack / size (includes the 2 × 0.25% pool fee and price impact)
      gasBuy: number;
      gasSell: number;
    }
  | { ok: false; stage: SimStage; error: string };

export type SimCall = { status: Hex; returnData: Hex; gasUsed: Hex; error?: { message?: string } };

const bps = (got: bigint, expected: bigint): number => (expected > 0n ? Math.max(0, Number(((expected - got) * 10_000n) / expected)) : 0);

/** A fresh simulated sender per call, so nothing about it is on a blacklist. */
export function simSender(token: Address): Address {
  return `0x${keccak256(toHex(`launchhunter.sim:${token}:${Date.now()}:${Math.random()}`)).slice(26)}` as Address;
}

export async function simulateRoundTrip(
  client: PublicClient,
  p: { router: Address; wbnb: Address; token: Address; sizeWei: bigint },
): Promise<RoundTrip> {
  const sim = simSender(p.token);
  const buyPath = [p.wbnb, p.token] as const;
  const sellPath = [p.token, p.wbnb] as const;
  const call = (to: Address, data: Hex, value?: bigint) => ({ from: sim, to, data, ...(value ? { value: toHex(value) } : {}) });

  // Pass 1: buy and read the received balance (the sell amount depends on it).
  const buyCalls = [
    call(p.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'getAmountsOut', args: [p.sizeWei, buyPath] })),
    call(p.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens', args: [0n, buyPath, sim, MAX] }), p.sizeWei),
    call(p.token, encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [sim] })),
  ];
  let res: { calls: SimCall[] }[];
  try {
    res = await simulate(client, sim, p.sizeWei, [buyCalls]);
  } catch (e) {
    return { ok: false, stage: 'rpc', error: (e as Error).message.split('\n')[0] ?? 'rpc' };
  }
  const [q, buy, bal] = res[0]?.calls ?? [];
  if (!q || q.status !== '0x1') return fail('quote', q);
  if (!buy || buy.status !== '0x1') return fail('buy', buy);
  if (!bal || bal.status !== '0x1') return fail('balance', bal);
  const expected = last(decodeFunctionResult({ abi: ROUTER_ABI, functionName: 'getAmountsOut', data: q.returnData }));
  const qty = BigInt(bal.returnData);
  if (qty === 0n) return { ok: false, stage: 'buy', error: 'received 0 tokens' };

  // Pass 2: the same buy, then sell everything received.
  const sellCalls = [
    ...buyCalls.slice(1, 2),
    call(p.token, encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [p.router, MAX] })),
    call(p.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'getAmountsOut', args: [qty, sellPath] })),
    call(p.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'swapExactTokensForTokensSupportingFeeOnTransferTokens', args: [qty, 0n, sellPath, sim, MAX] })),
    call(p.wbnb, encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [sim] })),
  ];
  try {
    res = await simulate(client, sim, p.sizeWei, [sellCalls]);
  } catch (e) {
    return { ok: false, stage: 'rpc', error: (e as Error).message.split('\n')[0] ?? 'rpc' };
  }
  const [, approve, sq, sell, wb] = res[0]?.calls ?? [];
  if (!approve || approve.status !== '0x1') return fail('approve', approve);
  if (!sq || sq.status !== '0x1') return fail('sell', sq);
  if (!sell || sell.status !== '0x1') return fail('sell', sell);
  if (!wb || wb.status !== '0x1') return fail('sell', wb);
  const sellExpected = last(decodeFunctionResult({ abi: ROUTER_ABI, functionName: 'getAmountsOut', data: sq.returnData }));
  const bnbBack = BigInt(wb.returnData);
  return {
    ok: true,
    qty,
    bnbBack,
    buyTaxBps: bps(qty, expected),
    sellTaxBps: bps(bnbBack, sellExpected),
    roundTripBps: bps(bnbBack, p.sizeWei),
    gasBuy: Number(BigInt(buy.gasUsed)),
    gasSell: Number(BigInt(sell.gasUsed)),
  };
}

const last = (a: readonly bigint[]): bigint => a[a.length - 1] ?? 0n;

function fail(stage: SimStage, c: SimCall | undefined): RoundTrip {
  return { ok: false, stage, error: c?.error?.message?.slice(0, 160) ?? (c ? 'reverted' : 'missing result') };
}

export async function simulate(client: PublicClient, sim: Address, value: bigint, blocks: unknown[][]) {
  return (await client.request({
    method: 'eth_simulateV1' as never,
    params: [
      {
        blockStateCalls: blocks.map((calls, i) => ({
          ...(i === 0 ? { stateOverrides: { [sim]: { balance: toHex(value * 2n + 10n ** 18n) } } } : {}),
          calls,
        })),
      },
      'latest',
    ] as never,
  })) as { calls: SimCall[] }[];
}

/** V2 constant-product output with PancakeSwap's 0.25% fee. */
export function v2AmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * 9975n;
  return (inWithFee * reserveOut) / (reserveIn * 10_000n + inWithFee);
}
