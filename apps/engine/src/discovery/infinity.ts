import type { Address, Hex } from '@lh/shared';
import { decodeEventLog } from 'viem';
import { ev, topic } from './abis';
import type { Quotes } from './quotes';
import { BoundedMap, NONE, type DiscoverySource, type RawLog, type SourceResult } from './types';

/** CL hook-callback bits (ICLHooks.sol offsets, low 16 bits of `parameters`). */
export const CL_HOOK_BITS = [
  'beforeInitialize', 'afterInitialize', 'beforeAddLiquidity', 'afterAddLiquidity',
  'beforeRemoveLiquidity', 'afterRemoveLiquidity', 'beforeSwap', 'afterSwap',
  'beforeDonate', 'afterDonate', 'beforeSwapReturnsDelta', 'afterSwapReturnsDelta',
  'afterAddLiqReturnsDelta', 'afterRemoveLiqReturnsDelta',
] as const;

export function hookBitmap(parameters: Hex): number {
  return Number(BigInt(parameters) & 0xffffn);
}

export function hookNames(bitmap: number): string[] {
  return CL_HOOK_BITS.filter((_, i) => (bitmap >> i) & 1);
}

const ZERO = '0x0000000000000000000000000000000000000000';

type Pool = {
  token: Address;
  quote: Address;
  quoteIs0: boolean;
  hooks: Address;
  fee: number;
  bitmap: number;
  /** CL only: current sqrt price as a float (sqrtPriceX96 / 2^96). */
  sqrtP?: number;
};

const sqrtAtTick = (tick: number) => Math.pow(1.0001, tick / 2);

/**
 * Token amounts for a CL liquidity add (Uniswap v3 math, floats: good enough for a gate).
 * Returns raw units of [amount0, amount1].
 */
export function clAmounts(liquidity: bigint, sqrtP: number, tickLower: number, tickUpper: number): [number, number] {
  const L = Number(liquidity);
  const a = sqrtAtTick(tickLower);
  const b = sqrtAtTick(tickUpper);
  if (sqrtP <= a) return [(L * (b - a)) / (a * b), 0];
  if (sqrtP >= b) return [0, L * (b - a)];
  return [(L * (b - sqrtP)) / (sqrtP * b), L * (sqrtP - a)];
}

function notesFor(p: Pool, extra: string[]): string[] {
  const n = [`fee=${p.fee}`, ...extra];
  if (p.hooks.toLowerCase() !== ZERO) {
    n.push(`hooks=${p.hooks}`, `hookBits=0x${p.bitmap.toString(16)}`);
    for (const h of hookNames(p.bitmap)) if (/Swap|RemoveLiq/.test(h)) n.push(`hook:${h}`);
  }
  if (p.fee >= 100_000) n.push('fee>=10%'); // Infinity fee is in hundredths of a bip (1e6 = 100%)
  return n;
}

/**
 * PancakeSwap Infinity CL: Initialize (pool + hooks + price) → first ModifyLiquidity with
 * liquidityDelta > 0 fires. Native BNB is currency address(0).
 */
export class InfinityClSource implements DiscoverySource {
  readonly name = 'infinity-cl' as const;
  readonly topics = [topic.clInitialize, topic.clModifyLiquidity] as const;
  private readonly pending = new BoundedMap<string, Pool>(50_000);
  private readonly manager: string;

  constructor(manager: Address, private readonly quotes: Quotes, private readonly onPool?: (token: Address, pool: Hex, quote: Address) => void) {
    this.manager = manager.toLowerCase();
  }

  get tracking(): number {
    return this.pending.size;
  }

  onLog(log: RawLog): SourceResult {
    if (log.address.toLowerCase() !== this.manager) return NONE;
    const t0 = log.topics[0];
    if (t0 === topic.clInitialize) {
      const { args } = decodeEventLog({ abi: [ev.clInitialize], data: log.data, topics: log.topics as [] });
      const side = this.quotes.split(args.currency0, args.currency1);
      if (!side) return NONE;
      this.pending.set(args.id, {
        ...side,
        hooks: args.hooks,
        fee: args.fee,
        bitmap: hookBitmap(args.parameters),
        sqrtP: Number(args.sqrtPriceX96) / 2 ** 96,
      });
      this.onPool?.(side.token, args.id, side.quote);
      return NONE;
    }
    if (t0 === topic.clModifyLiquidity) {
      const id = log.topics[1]!;
      const p = this.pending.get(id);
      if (!p) return NONE;
      const { args } = decodeEventLog({ abi: [ev.clModifyLiquidity], data: log.data, topics: log.topics as [] });
      if (args.liquidityDelta <= 0n) return NONE;
      this.pending.delete(id);
      const [a0, a1] = clAmounts(args.liquidityDelta, p.sqrtP!, args.tickLower, args.tickUpper);
      const q = p.quoteIs0 ? a0 : a1;
      return {
        kind: 'launch',
        event: {
          id: '',
          source: 'infinity-cl',
          token: p.token,
          quote: p.quote,
          pool: id,
          hooks: p.hooks,
          liquidityQuote: BigInt(Math.floor(q)),
          notes: notesFor(p, q < 1 ? ['single-sided'] : []),
          ...(log.blockNumber ? { block: BigInt(log.blockNumber) } : {}),
          ...(log.transactionHash ? { txHash: log.transactionHash } : {}),
        },
      };
    }
    return NONE;
  }
}

/** Bin amounts are packed per bin: low 128 bits = currency0 (x), high 128 bits = currency1 (y). */
export function sumBinAmounts(amounts: readonly Hex[]): [bigint, bigint] {
  const MASK = (1n << 128n) - 1n;
  let x = 0n;
  let y = 0n;
  for (const a of amounts) {
    const v = BigInt(a);
    x += v & MASK;
    y += v >> 128n;
  }
  return [x, y];
}

/**
 * PancakeSwap Infinity Bin: Initialize → first Mint fires.
 * NOTE: no Bin Initialize/Mint was seen on mainnet during Phase 2 (~7.5 h window), so the
 * topic and the amounts packing are from source code, not yet confirmed on a real log.
 */
export class InfinityBinSource implements DiscoverySource {
  readonly name = 'infinity-bin' as const;
  readonly topics = [topic.binInitialize, topic.binMint] as const;
  private readonly pending = new BoundedMap<string, Pool>(50_000);
  private readonly manager: string;

  constructor(manager: Address, private readonly quotes: Quotes, private readonly onPool?: (token: Address, pool: Hex, quote: Address) => void) {
    this.manager = manager.toLowerCase();
  }

  onLog(log: RawLog): SourceResult {
    if (log.address.toLowerCase() !== this.manager) return NONE;
    const t0 = log.topics[0];
    if (t0 === topic.binInitialize) {
      const { args } = decodeEventLog({ abi: [ev.binInitialize], data: log.data, topics: log.topics as [] });
      const side = this.quotes.split(args.currency0, args.currency1);
      if (!side) return NONE;
      this.pending.set(args.id, { ...side, hooks: args.hooks, fee: args.fee, bitmap: hookBitmap(args.parameters) });
      this.onPool?.(side.token, args.id, side.quote);
      return NONE;
    }
    if (t0 === topic.binMint) {
      const id = log.topics[1]!;
      const p = this.pending.get(id);
      if (!p) return NONE;
      const { args } = decodeEventLog({ abi: [ev.binMint], data: log.data, topics: log.topics as [] });
      this.pending.delete(id);
      const [x, y] = sumBinAmounts(args.amounts);
      const q = p.quoteIs0 ? x : y;
      return {
        kind: 'launch',
        event: {
          id: '',
          source: 'infinity-bin',
          token: p.token,
          quote: p.quote,
          pool: id,
          hooks: p.hooks,
          liquidityQuote: q,
          notes: notesFor(p, q === 0n ? ['single-sided', 'bin-decode-unconfirmed'] : ['bin-decode-unconfirmed']),
          ...(log.blockNumber ? { block: BigInt(log.blockNumber) } : {}),
          ...(log.transactionHash ? { txHash: log.transactionHash } : {}),
        },
      };
    }
    return NONE;
  }
}
