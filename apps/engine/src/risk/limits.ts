/**
 * Fuller sell simulation (spec §7.2 step 1, Phase 4): what the entry round trip (execution/paperSim.ts)
 * does not test.
 *
 *   transfer tax   buy a little, send half of it to a second wallet, read what arrived;
 *   size traps     buy at a large size (default 0.05 BNB, ~100x our LIVE size): a max-tx / max-wallet
 *                  limit or a size-dependent tax shows up here, then sell it all and read the sell tax.
 *
 * Two eth_simulateV1 calls on `latest`, nothing sent. Every field is null when its step could not run.
 */
import type { Address, Hex } from '@lh/shared';
import { decodeFunctionResult, encodeFunctionData, parseAbi, toHex, type PublicClient } from 'viem';
import { simSender, simulate, type SimCall } from '../execution/paperSim';

const ROUTER = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);
const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);
const MAX = (1n << 256n) - 1n;

export type Limits = {
  transferOk: boolean | null;
  transferTaxBps: number | null;
  bigBuyOk: boolean | null;
  bigBuyTaxBps: number | null;
  bigSellOk: boolean | null;
  bigSellTaxBps: number | null;
  /** first failing step, for the record */
  error: string | null;
};

const ok = (c: SimCall | undefined) => !!c && c.status === '0x1';
const bps = (got: bigint, expected: bigint) => (expected > 0n ? Math.max(0, Number(((expected - got) * 10_000n) / expected)) : 0);
const lastOf = (d: Hex) => {
  const a = decodeFunctionResult({ abi: ROUTER, functionName: 'getAmountsOut', data: d });
  return a[a.length - 1] ?? 0n;
};

export async function probeLimits(
  client: PublicClient,
  p: { router: Address; wbnb: Address; token: Address; smallWei: bigint; bigWei?: bigint },
): Promise<Limits> {
  const out: Limits = { transferOk: null, transferTaxBps: null, bigBuyOk: null, bigBuyTaxBps: null, bigSellOk: null, bigSellTaxBps: null, error: null };
  const big = p.bigWei ?? 50_000_000_000_000_000n;
  const sim = simSender(p.token);
  const sim2 = simSender(p.token);
  const buyPath = [p.wbnb, p.token] as const;
  const sellPath = [p.token, p.wbnb] as const;
  const call = (to: Address, data: Hex, value?: bigint) => ({ from: sim, to, data, ...(value ? { value: toHex(value) } : {}) });
  const buy = (v: bigint) => call(p.router, encodeFunctionData({ abi: ROUTER, functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens', args: [0n, buyPath, sim, MAX] }), v);
  const balOf = (who: Address) => call(p.token, encodeFunctionData({ abi: ERC20, functionName: 'balanceOf', args: [who] }));
  const quote = (v: bigint, path: readonly [Address, Address]) => call(p.router, encodeFunctionData({ abi: ROUTER, functionName: 'getAmountsOut', args: [v, path] }));

  try {
    // A: small buy → balance; big quote → big buy → balance
    const a = (await simulate(client, sim, big + p.smallWei, [[buy(p.smallWei), balOf(sim), quote(big, buyPath), buy(big), balOf(sim)]]))[0]?.calls ?? [];
    const [b1, bal1, q2, b2, bal2] = a;
    if (!ok(b1) || !ok(bal1)) return { ...out, error: 'small buy failed' };
    const small = BigInt(bal1!.returnData);
    out.bigBuyOk = ok(b2) && ok(bal2);
    if (!out.bigBuyOk) out.error = `big buy: ${b2?.error?.message?.slice(0, 120) ?? 'reverted'}`;
    const bigGot = out.bigBuyOk ? BigInt(bal2!.returnData) - small : 0n;
    if (out.bigBuyOk && ok(q2)) out.bigBuyTaxBps = bps(bigGot, lastOf(q2!.returnData));

    // B: small buy → transfer half to sim2 → sim2 balance; [big buy → approve → quote → sell → WBNB]
    const half = small / 2n;
    const calls = [
      buy(p.smallWei),
      call(p.token, encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [sim2, half] })),
      balOf(sim2),
    ];
    if (bigGot > 0n) {
      calls.push(
        buy(big),
        call(p.token, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [p.router, MAX] })),
        quote(bigGot, sellPath),
        call(p.router, encodeFunctionData({ abi: ROUTER, functionName: 'swapExactTokensForTokensSupportingFeeOnTransferTokens', args: [bigGot, 0n, sellPath, sim, MAX] })),
        call(p.wbnb, encodeFunctionData({ abi: ERC20, functionName: 'balanceOf', args: [sim] })),
      );
    }
    const b = (await simulate(client, sim, big + p.smallWei, [calls]))[0]?.calls ?? [];
    const [, tr, bal3, , ap, sq, sell, wb] = b;
    out.transferOk = half > 0n ? ok(tr) && ok(bal3) : null;
    if (out.transferOk) out.transferTaxBps = bps(BigInt(bal3!.returnData), half);
    else if (out.transferOk === false) out.error ??= `transfer: ${tr?.error?.message?.slice(0, 120) ?? 'reverted'}`;
    if (bigGot > 0n) {
      out.bigSellOk = ok(ap) && ok(sq) && ok(sell) && ok(wb);
      if (out.bigSellOk) out.bigSellTaxBps = bps(BigInt(wb!.returnData), lastOf(sq!.returnData));
      else out.error ??= `big sell: ${(sell ?? ap)?.error?.message?.slice(0, 120) ?? 'reverted'}`;
    }
  } catch (e) {
    out.error = `rpc: ${(e as Error).message.split('\n')[0]?.slice(0, 120)}`;
  }
  return out;
}
