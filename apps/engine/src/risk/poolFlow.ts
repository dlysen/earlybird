/**
 * Who has traded a V2 pool since its liquidity was added (sniper-bait study, 2026-12-08).
 *
 * Finding: one wallet network adds LP, seeds the pool with its own dust buy one block later, then either runs
 * a scripted pump (6–7 buys ~0.6 BNB from block ~+30) or, when an outside buyer gets in first, pulls the LP
 * ~35 blocks after that buy. On Dec 7 every pool our LIVE executor bought (4/4) was pulled at +34..36 with
 * no other buyer; 13 of the 14 we didn't buy were not pulled within 300 blocks. PAPER never buys for real, so
 * it never set the trap off and rode the pump: its wins there could not be made real.
 *
 * So before an entry we look at the pool's buyers:
 * - `seededBy`: the first swapper. A red-flagged (learned bait) wallet → `bait-seeded`, never enter.
 * - `independent`: distinct buyers (tx sender) with at least `minBuyBnb`, not flagged, not the deployer and
 *   not us. Fewer than ENTRY_MIN_BUYERS → `few-buyers`: we would be the first outside buyer.
 *
 * Reads only address-filtered Swap logs (allowed by the public RPC) plus one tx lookup per swap, newest
 * buyers looked up lazily and cached; at most `maxLookups` per read.
 */
import { parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';

const SWAP = parseAbiItem('event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)');
const BURN = parseAbiItem('event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to)');
const PAIR = parseAbi(['function token0() view returns (address)']);

export type FlowSwap = { block: bigint; from: Address; side: 'buy' | 'sell'; bnb: number; us: boolean };

export type PoolFlowResult = {
  /** tx sender of the first swap after the LP add (null = no swap yet) */
  seededBy: Address | null;
  /** distinct outside buyers that count (see the header) */
  independent: Address[];
  /** every swap looked at, oldest first */
  swaps: FlowSwap[];
  /** first Burn (LP removal) in the range, if any */
  burnBlock: bigint | null;
  /** swaps whose sender was not looked up (lookup cap); counted as unknown, never as independent */
  unread: number;
};

export type PoolFlowOptions = {
  wbnb: Address;
  /** our executor (LIVE buys): never counted as an outside buyer */
  executor?: Address | null;
  /** a learned bait wallet (red flag kind `wallet`) */
  isFlagged: (wallet: string) => boolean;
  /** buys below this (BNB) don't count: dust "activity" swaps */
  minBuyBnb: number;
  /** stop once this many independent buyers are found */
  enough: number;
  maxLookups?: number;
};

export class PoolFlow {
  private readonly token0 = new Map<string, string>();
  private readonly senders = new Map<string, Address>(); // tx hash → from
  lookups = 0;

  constructor(private readonly client: Pick<PublicClient, 'getLogs' | 'readContract' | 'getTransaction'>) {}

  async read(pair: Address, fromBlock: bigint, o: PoolFlowOptions & { toBlock?: bigint; exclude?: (string | null | undefined)[] }): Promise<PoolFlowResult> {
    const wbnb = o.wbnb.toLowerCase();
    const p = pair.toLowerCase();
    let t0 = this.token0.get(p);
    if (!t0) {
      t0 = (await this.client.readContract({ address: pair, abi: PAIR, functionName: 'token0' })).toLowerCase();
      this.token0.set(p, t0);
    }
    const bnbIs0 = t0 === wbnb;
    const range = { address: pair, fromBlock, ...(o.toBlock !== undefined ? { toBlock: o.toBlock } : {}) };
    const [logs, burns] = await Promise.all([this.client.getLogs({ ...range, event: SWAP }), this.client.getLogs({ ...range, event: BURN })]);
    const ex = o.executor?.toLowerCase();
    const exclude = new Set((o.exclude ?? []).filter((x): x is string => !!x).map((x) => x.toLowerCase()));
    const max = o.maxLookups ?? 40;
    let looked = 0;
    let unread = 0;
    const swaps: FlowSwap[] = [];
    const independent = new Set<Address>();
    let seededBy: Address | null = null;
    for (const [i, e] of logs.entries()) {
      const a = e.args;
      const bnbIn = Number((bnbIs0 ? a.amount0In : a.amount1In) ?? 0n) / 1e18;
      const bnbOut = Number((bnbIs0 ? a.amount0Out : a.amount1Out) ?? 0n) / 1e18;
      const us = !!ex && (a.to?.toLowerCase() === ex || a.sender?.toLowerCase() === ex);
      const hash = e.transactionHash as Hex;
      let from = this.senders.get(hash);
      if (!from && !us) {
        if (looked >= max) {
          unread++;
          continue;
        }
        looked++;
        this.lookups++;
        from = (await this.client.getTransaction({ hash })).from.toLowerCase() as Address;
        this.senders.set(hash, from);
        if (this.senders.size > 20_000) this.senders.delete(this.senders.keys().next().value!);
      }
      const who = (from ?? ex ?? '0x') as Address;
      const s: FlowSwap = { block: e.blockNumber!, from: who, side: bnbIn > 0 ? 'buy' : 'sell', bnb: bnbIn > 0 ? bnbIn : bnbOut, us };
      swaps.push(s);
      if (i === 0 || (seededBy === null && !us)) seededBy = us ? null : who;
      if (!us && s.side === 'buy' && s.bnb >= o.minBuyBnb && !o.isFlagged(who) && !exclude.has(who)) independent.add(who);
      if (independent.size >= o.enough) break;
    }
    return { seededBy, independent: [...independent], swaps, burnBlock: burns[0]?.blockNumber ?? null, unread };
  }
}

/** Entry reasons from a flow read: `bait-seeded` (final) and `few-buyers` (may clear on a later check). */
export function flowReasons(f: PoolFlowResult, o: { isFlagged: (w: string) => boolean; minBuyers: number }): string[] {
  const out: string[] = [];
  if (f.seededBy && o.isFlagged(f.seededBy)) out.push('bait-seeded');
  if (f.independent.length < o.minBuyers) out.push('few-buyers');
  return out;
}

/**
 * After a LIVE position was rugged: was it a bait pool? True when the LP was pulled within `withinBlocks` of
 * our buy and nobody outside the pool's own wallets bought before the pull. Returns the wallets to flag
 * (every swapper before the pull except us; the LP adder is flagged by the normal rug learning).
 */
export function baitWallets(f: PoolFlowResult, ourBlock: bigint, withinBlocks: number, minBuyBnb: number): Address[] | null {
  if (f.burnBlock === null || f.burnBlock < ourBlock || f.burnBlock - ourBlock > BigInt(withinBlocks)) return null;
  const before = f.swaps.filter((s) => s.block <= f.burnBlock! && !s.us);
  const realBuyers = new Set(before.filter((s) => s.side === 'buy' && s.bnb >= minBuyBnb).map((s) => s.from));
  // the network's own swaps are dust; a real buyer besides us means it was not bait aimed at us
  if (realBuyers.size > 0) return null;
  return [...new Set(before.map((s) => s.from))];
}
