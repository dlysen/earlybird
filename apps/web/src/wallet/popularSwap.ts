// Popular-token swaps through EarlyBirdSwap (contracts/src/EarlyBirdSwap.sol): route candidates, quotes
// (PancakeSwap V2 getAmountsOut, V3 QuoterV2) and the contract call for the best one. The fee is always in a
// base asset (USDT or BNB): from the input on a contract "buy", from the output on a contract "sell".
import { BSC } from '@lh/chain';
import { encodePacked, parseAbi, type Address, type Hex, type PublicClient } from 'viem';

export const USDT = BSC.USDT as Address;
export const WBNB = BSC.WBNB as Address;
const V2_ROUTER = BSC.pancakeV2.router as Address;
/** PancakeSwap V3 QuoterV2 (factory() checked on-chain = the V3 factory, 2026-12-17) */
const QUOTER = '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997' as Address;

export const SWAP_ABI = parseAbi([
  'function buyV2(address[] path, uint256 amountIn, uint256 minOut, uint256 deadline) payable',
  'function buyV3(bytes path, uint256 amountIn, uint256 minOut, uint256 deadline) payable',
  'function sellV2(address[] path, uint256 amountIn, uint256 minOut, uint256 deadline, bool toNative)',
  'function sellV3(bytes path, uint256 amountIn, uint256 minOut, uint256 deadline, bool toNative)',
  'function feeBps() view returns (uint16)',
  'function paused() view returns (bool)',
]);
const V2_ABI = parseAbi(['function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)']);
const QUOTER_ABI = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] a, uint32[] b, uint256 gas)']);

/** What the member does on the page. `token` is the Popular token (WBNB for the BNB row). */
export type Trade = { side: 'buy' | 'sell'; token: Address; base: 'USDT' | 'BNB'; amountIn: bigint };

/** One route to try. V3 `tokens`/`fees` are packed into the path bytes. */
export type Route = { kind: 'v2'; tokens: Address[] } | { kind: 'v3'; tokens: Address[]; fees: number[] };

export type Plan = {
  /** the contract function: fee from the input ("buy") or from the output ("sell") */
  fn: 'buy' | 'sell';
  tokenIn: Address;
  tokenOut: Address;
  /** BNB is paid (msg.value) / received (toNative) */
  payNative: boolean;
  receiveNative: boolean;
};

const lower = (a: string) => a.toLowerCase();
const isBase = (a: string) => lower(a) === lower(USDT) || lower(a) === lower(WBNB);

/**
 * Which contract function and token pair a trade uses. The fee must sit on a base asset: a buy pays with a base
 * asset (fee from the input); a sell receives one (fee from the output). The BNB row is the exception both ways:
 * buying BNB with USDT is a contract sell (fee from the BNB out), selling BNB for USDT a contract buy.
 */
export function planOf(t: Trade): Plan {
  const base = t.base === 'BNB' ? WBNB : USDT;
  const tokenIsBnb = lower(t.token) === lower(WBNB);
  if (tokenIsBnb) {
    // the BNB row: the other side is always USDT
    return t.side === 'buy'
      ? { fn: 'sell', tokenIn: USDT, tokenOut: WBNB, payNative: false, receiveNative: true }
      : { fn: 'buy', tokenIn: WBNB, tokenOut: USDT, payNative: true, receiveNative: false };
  }
  return t.side === 'buy'
    ? { fn: 'buy', tokenIn: base, tokenOut: t.token, payNative: t.base === 'BNB', receiveNative: false }
    : { fn: 'sell', tokenIn: t.token, tokenOut: base, payNative: false, receiveNative: t.base === 'BNB' };
}

/** Route candidates between two tokens: V2 direct and via the other base; V3 every fee tier, direct and via a base. */
export function routesFor(tokenIn: Address, tokenOut: Address): Route[] {
  const out: Route[] = [{ kind: 'v2', tokens: [tokenIn, tokenOut] }];
  const tiers = [100, 500, 2500, 10000];
  for (const f of tiers) out.push({ kind: 'v3', tokens: [tokenIn, tokenOut], fees: [f] });
  // a hop through the other base asset (USDT <-> WBNB pools are deepest at the 100 tier)
  const mid = [USDT, WBNB].find((b) => lower(b) !== lower(tokenIn) && lower(b) !== lower(tokenOut));
  if (mid && !(isBase(tokenIn) && isBase(tokenOut))) {
    out.push({ kind: 'v2', tokens: [tokenIn, mid, tokenOut] });
    for (const f of [500, 2500, 10000]) {
      const fees = isBase(tokenIn) ? [100, f] : [f, 100]; // the base-to-base hop is the 100 tier
      out.push({ kind: 'v3', tokens: [tokenIn, mid, tokenOut], fees });
    }
  }
  return out;
}

export function v3Path(r: Extract<Route, { kind: 'v3' }>): Hex {
  const types: ('address' | 'uint24')[] = [];
  const vals: (Address | number)[] = [];
  r.tokens.forEach((t, i) => {
    types.push('address');
    vals.push(t);
    if (i < r.fees.length) {
      types.push('uint24');
      vals.push(r.fees[i]!);
    }
  });
  return encodePacked(types, vals);
}

export const routeLabel = (r: Route, sym: (a: Address) => string) =>
  `PancakeSwap ${r.kind.toUpperCase()} · ${r.tokens.map(sym).join(' → ')}${r.kind === 'v3' ? ` (${r.fees.map((f) => `${f / 10_000}%`).join(' / ')})` : ''}`;

export type Quote = { plan: Plan; route: Route; /** what the member receives after the fee */ out: bigint; fee: bigint; /** fee asset */ feeIn: 'input' | 'output' };

/** Best route after the fee. Null when no route returns anything. */
export async function bestQuote(client: PublicClient, t: Trade, feeBps: number): Promise<Quote | null> {
  const plan = planOf(t);
  const inFee = plan.fn === 'buy' ? (t.amountIn * BigInt(feeBps)) / 10_000n : 0n;
  const swapIn = t.amountIn - inFee;
  if (swapIn <= 0n) return null;
  const routes = routesFor(plan.tokenIn, plan.tokenOut);
  const outs = await Promise.all(
    routes.map(async (r) => {
      try {
        if (r.kind === 'v2') {
          const a = await client.readContract({ address: V2_ROUTER, abi: V2_ABI, functionName: 'getAmountsOut', args: [swapIn, r.tokens] });
          return a[a.length - 1] ?? 0n;
        }
        const q = await client.simulateContract({ address: QUOTER, abi: QUOTER_ABI, functionName: 'quoteExactInput', args: [v3Path(r), swapIn] });
        return q.result[0];
      } catch {
        return 0n;
      }
    }),
  );
  let best: Quote | null = null;
  routes.forEach((r, i) => {
    const gross = outs[i]!;
    if (gross <= 0n) return;
    const outFee = plan.fn === 'sell' ? (gross * BigInt(feeBps)) / 10_000n : 0n;
    const net = gross - outFee;
    if (!best || net > best.out) best = { plan, route: r, out: net, fee: plan.fn === 'buy' ? inFee : outFee, feeIn: plan.fn === 'buy' ? 'input' : 'output' };
  });
  return best;
}

/** The EarlyBirdSwap call for a quote; minOut = quote minus the slippage. */
export function callFor(q: Quote, amountIn: bigint, slippageBps: number, deadline: bigint) {
  const minOut = (q.out * BigInt(10_000 - slippageBps)) / 10_000n || 1n;
  const v2 = q.route.kind === 'v2';
  const path = v2 ? q.route.tokens : v3Path(q.route as Extract<Route, { kind: 'v3' }>);
  if (q.plan.fn === 'buy') {
    return {
      functionName: v2 ? ('buyV2' as const) : ('buyV3' as const),
      args: [path, amountIn, minOut, deadline] as const,
      value: q.plan.payNative ? amountIn : 0n,
      minOut,
    };
  }
  return {
    functionName: v2 ? ('sellV2' as const) : ('sellV3' as const),
    args: [path, amountIn, minOut, deadline, q.plan.receiveNative] as const,
    value: 0n,
    minOut,
  };
}
