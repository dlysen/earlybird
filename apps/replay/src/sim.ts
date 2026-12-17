/**
 * Phase 8 replay of one launch: buy at a chosen block from the recorded V2 reserves, then run the
 * engine's own exit rules (decideExit / emergencyOf) block by block, filling each exit on the next
 * block like the paper manager does. Pure and deterministic.
 *
 * `emergencyFill`:
 *  - 'optimistic' = like the paper manager: sell into whatever is left in the pool;
 *  - 'conservative' = an emergency exit into a pool holding < 10% of its BNB at entry gets nothing
 *    (the rugger / faster bots took the leftovers, or the sell no longer works).
 */
import { decideExit, emergencyOf, type ExitParams, type ExitState } from '../../engine/src/positions/exits';
import { v2AmountOut } from '../../engine/src/execution/paperSim';

/** Reserves after the last Sync in block `b` (offset from the launch block). */
export type PathPoint = { b: number; rt: bigint; rq: bigint };

export type ReplayParams = {
  sizeWei: bigint;
  entryDelayBlocks: number;
  buyTaxBps: number;
  sellTaxBps: number;
  exits: ExitParams;
  blockDropPct: number;
  fromEntryPct: number;
  blockMs: number;
  gasPerTxWei: bigint;
  emergencyFill: 'optimistic' | 'conservative';
  /** Sells revert (a lane got TRAPPED on this token): every sell returns nothing. */
  sellFails: boolean;
};

export type ReplayResult =
  | { entered: false; why: string }
  | {
      entered: true;
      costWei: bigint;
      proceedsWei: bigint;
      gasWei: bigint;
      pnlWei: bigint;
      exit: string;
      peak: number;
      holdBlocks: number;
      entryQuoteWei: bigint;
    };

/** Latest point at or before block `b` (points sorted by b). */
function at(path: PathPoint[], b: number, hint = 0): { p: PathPoint | null; i: number } {
  let i = hint;
  if (i >= path.length || path[i]!.b > b) i = 0;
  let found = -1;
  for (; i < path.length && path[i]!.b <= b; i++) found = i;
  return found < 0 ? { p: null, i: 0 } : { p: path[found]!, i: found };
}

export function replay(path: PathPoint[], o: ReplayParams): ReplayResult {
  const entryBlock = o.entryDelayBlocks;
  const e = at(path, entryBlock).p;
  if (!e || e.rq <= 0n || e.rt <= 0n) return { entered: false, why: 'no-liquidity-at-entry' };
  const inAfterTax = (o.sizeWei * BigInt(10_000 - o.buyTaxBps)) / 10_000n;
  const qty0 = v2AmountOut(inAfterTax, e.rq, e.rt);
  if (qty0 <= 0n) return { entered: false, why: 'zero-out' };

  const s: ExitState = { qty0, qtyOpen: qty0, rungsHit: 0, peakMultiple: 1, openedAt: 0 };
  let proceeds = 0n;
  let gas = o.gasPerTxWei; // the buy
  let pending: { qty: bigint; reason: string; detail: string; rungsHit: number; fillAt: number } | null = null;
  let exit = 'open-at-end';
  let lastBlock = entryBlock;
  // after the recorded path ends the pool is taken as unchanged (the path covers the max hold)
  const timeBlock = entryBlock + Math.ceil(o.exits.maxHoldMs / o.blockMs);

  // walk only the blocks where something can change: a new Sync, a pending fill, the time exit
  let pi = 0;
  let hint = 0;
  const sellValue = (qty: bigint, rt: bigint, rq: bigint) => (o.sellFails ? 0n : (v2AmountOut(qty, rt, rq) * BigInt(10_000 - o.sellTaxBps)) / 10_000n);

  for (let guard = 0; guard < 1_000_000; guard++) {
    while (pi < path.length && path[pi]!.b <= lastBlock) pi++;
    const block = Math.min(pi < path.length ? path[pi]!.b : Infinity, pending ? pending.fillAt : Infinity, timeBlock > lastBlock ? timeBlock : Infinity);
    if (!Number.isFinite(block)) break;
    const cur = at(path, block, hint);
    hint = cur.i;
    const r = cur.p!;

    // 1. fill an exit decided on an earlier block
    if (pending && pending.fillAt <= block) {
      const qty = pending.qty > s.qtyOpen ? s.qtyOpen : pending.qty;
      let got = sellValue(qty, r.rt, r.rq);
      if (pending.reason === 'emergency' && o.emergencyFill === 'conservative' && r.rq * 10n < e.rq) got = 0n;
      proceeds += got;
      gas += o.gasPerTxWei;
      s.qtyOpen -= qty;
      s.rungsHit = Math.max(s.rungsHit, pending.rungsHit);
      const reason = pending.reason;
      exit = `${reason}: ${pending.detail}`;
      pending = null;
      if (s.qtyOpen <= 0n || reason !== 'take-profit') {
        s.qtyOpen = 0n;
        return done(block);
      }
    }

    // 2. mark
    const net = sellValue(s.qtyOpen, r.rt, r.rq);
    const costOpen = (o.sizeWei * s.qtyOpen) / s.qty0;
    const multiple = costOpen > 0n ? Number(net) / Number(costOpen) : 0;
    // reserves one block earlier: the previous Sync if this block had one, else unchanged
    const prev = r.b === block ? (cur.i > 0 ? path[cur.i - 1]! : null) : r;
    const emergency = emergencyOf(
      { quote: r.rq, prevQuote: prev ? prev.rq : null, entryQuote: e.rq, tokenReserve: r.rt, tokenSupply: null },
      { blockDropPct: o.blockDropPct, fromEntryPct: o.fromEntryPct },
    );
    if (!pending) {
      const d = decideExit(o.exits, s, multiple, (block - entryBlock) * o.blockMs, emergency);
      if (d) pending = { qty: d.sellQty, reason: d.reason, detail: d.detail, rungsHit: d.rungsHit, fillAt: block + 1 };
    }
    s.peakMultiple = Math.max(s.peakMultiple, multiple);
    lastBlock = block;
  }

  // path ended with tokens left: value them at the last reserves (a time-exit stand-in)
  if (s.qtyOpen > 0n) {
    const last = path[path.length - 1]!;
    proceeds += sellValue(s.qtyOpen, last.rt, last.rq);
    gas += o.gasPerTxWei;
    s.qtyOpen = 0n;
  }
  return done(lastBlock);

  function done(block: number): ReplayResult {
    return {
      entered: true,
      costWei: o.sizeWei,
      proceedsWei: proceeds,
      gasWei: gas,
      pnlWei: proceeds - o.sizeWei - gas,
      exit,
      peak: s.peakMultiple,
      holdBlocks: block - entryBlock,
      entryQuoteWei: e!.rq,
    };
  }
}
