/**
 * Paper position manager (spec §7.7). One position per token, V2 BNB pools.
 *
 * Every new head: one multicall reads each open pool's reserves and the token's total supply, marks
 * each position (value of the open tokens if sold now, after the measured sell tax), then:
 *   1. fills exits decided on an earlier block at THIS block's reserves (one block of latency, so a
 *      pull in the decision block leaves us selling into an empty pool, as it would live);
 *   2. checks pool emergencies (one-block BNB drop, drop since entry, forged supply), or an external
 *      signal from the launch checks (LP removed / pool drained);
 *   3. runs the exit rules (stop-loss, TP ladder, trailing, time).
 * Planned exits re-simulate the sell first (spec: never retry blindly): a failing sell marks the
 * position TRAPPED. Every `resimMs` (SELL_PROBE_MS) the sell is re-simulated anyway, to catch a tax switched on or
 * sells blocked later; those sims are shared across managers and recorded (positions/probes.ts).
 */
import { MAX_SELL_ORDERS, type Address, type SellOrder, type SellOrderSpec } from '@lh/shared';
import { randomUUID } from 'node:crypto';
import { parseAbi, type Hex, type PublicClient } from 'viem';
import type { Fill } from '../execution/live';
import { simulateRoundTrip, v2AmountOut, type RoundTrip } from '../execution/paperSim';
import type { PositionProfile } from '../strategy/rules';
import { decideExit, dueOrder, emergencyOf, orderText, type ExitDecision, type ExitParams, type ExitReason } from './exits';
import type { SellProbes } from './probes';

const PAIR = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)']);
const ERC20 = parseAbi(['function totalSupply() view returns (uint256)']);

export type PositionStatus = 'open' | 'closed' | 'trapped';

export type Position = {
  id: string;
  entryOrderId: string;
  launchId: string;
  token: Address;
  pair: Address;
  symbol: string | null;
  profile: PositionProfile;
  tokenIs0: boolean;
  qty0: bigint;
  qtyOpen: bigint;
  costWei: bigint; // BNB spent on tokens
  gasWei: bigint; // BNB spent on gas (entry + exits)
  proceedsWei: bigint; // BNB received from sells
  buyTaxBps: number;
  sellTaxBps: number;
  entryQuote: bigint; // pool BNB at entry
  prevQuote: bigint | null;
  lastMultiple: number;
  peakMultiple: number;
  rungsHit: number;
  openedAt: number;
  closedAt: number | null;
  status: PositionStatus;
  exitReason: string | null;
  /** PAPER = simulated fills; LIVE = real txs through LHExecutor (exits sell on-chain too). */
  mode: 'PAPER' | 'LIVE';
  /**
   * Scout positions: `manual` = only emergency exits run (LP pulled / pool drained / sell blocked);
   * the owner sells by hand. `auto` = the manager's exit rules too. Unset = the manager's rules.
   */
  exitMode?: 'manual' | 'auto';
  /** Scout positions: bought by the owner (manual) or by Scout auto mode. */
  entryTrigger?: 'manual' | 'auto';
  /** Scout positions: the owner's own sell orders (time / % gain / price), checked every block. */
  sellOrders?: SellOrder[];
  /** LIVE: the executor lots this position owns (its exits sell only these) */
  lotIds?: string[];
  /** a member buy: the member's wallet */
  member?: Address;
  /** token decimals (Scout positions), for the USD price of one token */
  decimals?: number;
  /** last pool price of one token in USD (needs decimals and the BNB price; not saved) */
  priceUsd?: number | null;
  /** LIVE entry order details (null for paper). */
  entry: { txHash: Hex; block: bigint; inclusionMs: number; builder: string | null; minOut: bigint } | null;
  /** PAPER only, honest paper: the head block at which the LP is assumed pulled (entered as the first outside buyer) */
  assumedPullAt?: bigint;
  pullAfter?: number;
};

export type Trade = {
  id: string;
  positionId: string;
  side: 'buy' | 'sell';
  qty: bigint;
  quoteWei: bigint;
  gasWei: bigint;
  pricePerToken: number; // BNB per raw token unit
  multiple: number | null;
  block: bigint | null;
  reason: string;
  detail: string | null;
  at: number;
  txHash: Hex | null;
};

/** One LIVE sell attempt (filled or not), for the orders table: why a LIVE sell failed where paper sold. */
export type SellAttempt = {
  id: string;
  position: Position;
  attempt: number;
  emergency: boolean;
  reason: string;
  expectedWei: bigint;
  minOut: bigint;
  qty: bigint;
  at: number;
  fill: Fill;
};

export type ManagerEvents = {
  /** LIVE only: every sell attempt with its tx and outcome. */
  onSellAttempt?: (a: SellAttempt) => void;
  onTrade: (p: Position, t: Trade) => void;
  /** Throttled mark-to-market and every state change. */
  onUpdate: (p: Position) => void;
  onClose: (p: Position) => void;
  log: (msg: string) => void;
};

export type ManagerConfig = ExitParams & {
  router: Address;
  wbnb: Address;
  blockDropPct: number;
  fromEntryPct: number;
  maxSellTaxBps: number;
  resimMs?: number;
  updateMs?: number;
  /** shared sell-probe recorder (sell sims shared across managers per token, timeline to the DB) */
  probes?: SellProbes;
  /** BNB price in USD (Scout price sell orders); 0 = unknown */
  bnbUsd?: () => number;
  /**
   * Failed sell sims in a row before a position is TRAPPED (default 1). Scout uses 3: on 2026-12-07 three
   * Scout positions were trapped by ONE failed sim (TRANSFER_FROM_FAILED) between hundreds of good ones.
   */
  trapAfterFails?: number;
  /** recovery reopens the position (owner keeps it) instead of selling it all (Scout) */
  reviveReopens?: boolean;
};

type Pending = { qty: bigint; reason: ExitReason; detail: string; rungsHit: number; multiple: number; /** a sell order that triggered it */ orderId?: string };

/** Sells LIVE positions on-chain (LiveExecutor). */
export type LiveSeller = {
  /** `lotIds`: sell only these lots (this position's), `amount` out of `of` tokens; else every lot of the token */
  sell(a: { token: Address; pair: Address; amount: bigint; minOut: bigint; emergency: boolean; head: bigint; lotIds?: bigint[]; of?: bigint }): Promise<Fill>;
  sellSlippageBps: number;
  /** Failed attempts (revert / dropped) before the position is marked TRAPPED. */
  maxAttempts: number;
};

export type OpenArgs = {
  launchId: string;
  token: Address;
  pair: Address;
  symbol: string | null;
  profile: PositionProfile;
  sizeWei: bigint;
  entryQuote: bigint;
  block: bigint | null;
  exitMode?: 'manual' | 'auto';
  entryTrigger?: 'manual' | 'auto';
  decimals?: number;
  /** honest paper (risk/poolFlow.ts): assume the LP is pulled this many blocks after the entry */
  pullAfterBlocks?: number;
  /** a member buy: the member's wallet (their own position, not counted in the Scout open cap) */
  member?: Address;
};

const pnlOf = (p: Position) => p.proceedsWei - p.costWei - p.gasWei;
export const realizedPnlWei = pnlOf;

export class PositionManager {
  private readonly open = new Map<string, Position>(); // by position id: several positions may hold one token (one per lot)
  private readonly pending = new Map<string, Pending>();
  private readonly busy = new Set<string>(); // a sell re-sim is in flight
  private readonly external = new Map<string, string>(); // token → emergency from launch checks
  private readonly lastSim = new Map<string, number>();
  private readonly lastUpdate = new Map<string, number>();
  private readonly simFails = new Map<string, number>(); // token → failed sell sims in a row
  private heads = 0;
  private head: bigint | null = null;
  private readonly liveBusy = new Set<string>(); // a live sell tx is in flight
  private readonly liveAttempts = new Map<string, number>();
  private readonly noLiveWarned = new Set<string>();
  gasPriceWei = 100_000_000n; // 0.1 gwei until the first refresh
  marks = 0;
  readErrors = 0;

  constructor(
    private readonly client: PublicClient,
    private readonly cfg: ManagerConfig,
    private readonly ev: ManagerEvents,
    private readonly live?: LiveSeller,
  ) {}

  get openCount(): number {
    return this.open.size;
  }

  /** Open positions bought for the bot itself (not member buys): the Scout open cap counts these. */
  get ownCount(): number {
    let n = 0;
    for (const p of this.open.values()) if (!p.member) n++;
    return n;
  }

  /** Any open position in this token (`own`: only the bot's own, not member buys). */
  holds(token: Address, own = false): boolean {
    const t = token.toLowerCase();
    for (const p of this.open.values()) if (p.token === t && (!own || !p.member)) return true;
    return false;
  }

  list(): Position[] {
    return [...this.open.values()];
  }

  /** Restore an open position after a restart. */
  restore(p: Position): void {
    this.open.set(p.id, p);
  }

  /**
   * Bring a TRAPPED position back to sell what is left (positions/recovery.ts decided the token sells
   * again: some launches freeze transfers for minutes, then lift it). Goes through the normal planned
   * exit: a fresh sell sim first (failing = TRAPPED again), then the next-block fill (LIVE: on-chain,
   * up to maxAttempts). `qty` = tokens really left (LIVE: the executor's balance).
   */
  revive(p: Position, qty: bigint, why: string): string | null {
    if (p.status !== 'trapped') return 'only a TRAPPED position can be retried';
    if (this.open.has(p.id)) return 'that position is already open';
    if (qty <= 0n) return 'nothing left to sell';
    p.status = 'open';
    p.exitReason = null;
    p.closedAt = null;
    p.prevQuote = null;
    p.qtyOpen = qty;
    this.open.set(p.id, p);
    if (this.cfg.reviveReopens) {
      // Scout: the owner keeps the position; its exit mode and sell orders run again
      this.lastSim.set(p.id, Date.now());
      this.ev.log(`[pos] ${label(p)} RECOVERY: ${why} → reopened`);
      this.ev.onUpdate(p);
      return null;
    }
    this.ev.log(`[pos] ${label(p)} RECOVERY: ${why} → sell all`);
    this.planned(p, { qty: p.qtyOpen, reason: 'manual', detail: `recovery: ${why}`.slice(0, 150), rungsHit: p.rungsHit, multiple: p.lastMultiple });
    return null;
  }

  /** Open from a successful paper round trip (the buy half is the fill). */
  openFrom(a: OpenArgs, sim: Extract<RoundTrip, { ok: true }>): Position {
    const gas = BigInt(sim.gasBuy) * this.gasPriceWei;
    return this.create(a, {
      mode: 'PAPER',
      qty: sim.qty,
      costWei: a.sizeWei,
      gasWei: gas,
      buyTaxBps: sim.buyTaxBps,
      sellTaxBps: sim.sellTaxBps,
      lastMultiple: Number(sim.bnbBack) / Number(a.sizeWei),
      entry: null,
      detail: `buy tax ${sim.buyTaxBps / 100}% · sell tax ${sim.sellTaxBps / 100}% · round trip ${sim.roundTripBps / 100}%`,
    });
  }

  /**
   * Open from a LIVE buy that landed (Bought event). Cost = BNB actually spent net of the in-tx
   * test-sell refund (amountIn + tip − testBack); quantity = tokens the executor kept.
   */
  openLive(a: OpenArgs, f: Extract<Fill, { ok: true }>, tipWei: bigint, minOut: bigint): Position {
    const qty = f.tokensOut ?? 0n;
    const cost = a.sizeWei + tipWei - (f.testBack ?? 0n);
    return this.create(a, {
      mode: 'LIVE',
      qty,
      costWei: cost > 0n ? cost : 1n,
      gasWei: f.gasUsed * f.gasPriceWei,
      buyTaxBps: f.buyTaxBps ?? 0,
      sellTaxBps: f.sellTaxBps ?? 0,
      lastMultiple: 1,
      entry: { txHash: f.hash, block: f.block, inclusionMs: f.inclusionMs, builder: f.firstBuilder, minOut },
      detail: `LIVE ${f.hash.slice(0, 12)}… · buy tax ${(f.buyTaxBps ?? 0) / 100}% · test-sell tax ${(f.sellTaxBps ?? 0) / 100}% · round trip ${(f.roundTripBps ?? 0) / 100}% · ${f.inclusionMs} ms via ${f.firstBuilder ?? '?'}`,
      block: f.block,
      txHash: f.hash,
      ...(f.lotIds?.length && { lotIds: f.lotIds }),
    });
  }

  private create(
    a: OpenArgs,
    o: { mode: 'PAPER' | 'LIVE'; qty: bigint; costWei: bigint; gasWei: bigint; buyTaxBps: number; sellTaxBps: number; lastMultiple: number; entry: Position['entry']; detail: string; block?: bigint; txHash?: Hex; lotIds?: bigint[] },
  ): Position {
    const token = a.token.toLowerCase() as Address;
    const sim = { qty: o.qty, buyTaxBps: o.buyTaxBps, sellTaxBps: o.sellTaxBps };
    const gas = o.gasWei;
    const p: Position = {
      id: randomUUID(),
      entryOrderId: randomUUID(),
      launchId: a.launchId,
      token,
      pair: a.pair.toLowerCase() as Address,
      symbol: a.symbol,
      profile: a.profile,
      tokenIs0: token < this.cfg.wbnb.toLowerCase(),
      qty0: sim.qty,
      qtyOpen: sim.qty,
      costWei: o.costWei,
      gasWei: gas,
      proceedsWei: 0n,
      buyTaxBps: sim.buyTaxBps,
      sellTaxBps: sim.sellTaxBps,
      entryQuote: a.entryQuote,
      prevQuote: null,
      lastMultiple: o.lastMultiple,
      peakMultiple: 1,
      rungsHit: 0,
      openedAt: Date.now(),
      closedAt: null,
      status: 'open',
      exitReason: null,
      mode: o.mode,
      entry: o.entry,
      ...(a.exitMode && { exitMode: a.exitMode }),
      ...(a.member && { member: a.member.toLowerCase() as Address }),
      ...(o.lotIds?.length && { lotIds: o.lotIds.map(String) }),
      ...(a.entryTrigger && { entryTrigger: a.entryTrigger }),
      ...(a.decimals !== undefined && { decimals: a.decimals }),
      ...(o.mode === 'PAPER' && a.pullAfterBlocks ? { pullAfter: a.pullAfterBlocks, ...(this.head !== null && { assumedPullAt: this.head + BigInt(a.pullAfterBlocks) }) } : {}),
    };
    this.open.set(p.id, p);
    this.lastSim.set(p.id, Date.now());
    this.ev.onTrade(p, {
      id: randomUUID(),
      positionId: p.id,
      side: 'buy',
      qty: sim.qty,
      quoteWei: o.costWei,
      gasWei: gas,
      pricePerToken: sim.qty > 0n ? Number(o.costWei) / Number(sim.qty) : 0,
      multiple: null,
      block: o.block ?? a.block,
      reason: `entry-${a.profile}`,
      detail: o.detail,
      at: p.openedAt,
      txHash: o.txHash ?? null,
    });
    this.ev.onUpdate(p);
    return p;
  }

  find(id: string): Position | undefined {
    for (const p of this.open.values()) if (p.id === id) return p;
    return undefined;
  }

  /**
   * Operator exit (dashboard / Telegram). A normal sell goes through the same re-simulation as a
   * planned exit (a failing sell = TRAPPED); `emergency` sells everything on the next block.
   * Returns an error text, or null when the sell is queued.
   */
  manualSell(id: string, pctOpen: number, emergency: boolean, by: string): string | null {
    const p = this.find(id);
    if (!p) return 'no open position with that id';
    if (!emergency && (this.busy.has(p.id) || this.pending.has(p.id))) return 'an exit is already in progress for this position';
    const pctInt = Math.max(1, Math.min(100, Math.round(pctOpen)));
    const qty = emergency || pctInt === 100 ? p.qtyOpen : (p.qtyOpen * BigInt(pctInt)) / 100n;
    if (qty <= 0n) return 'nothing left to sell';
    if (emergency) {
      this.ev.log(`[pos] ${label(p)} MANUAL EMERGENCY by ${by} → sell all next block`);
      this.pending.set(p.id, { qty, reason: 'emergency', detail: `manual emergency (${by})`, rungsHit: p.rungsHit, multiple: p.lastMultiple });
    } else {
      this.planned(p, { qty, reason: 'manual', detail: `manual ${pctInt}% (${by})`, rungsHit: p.rungsHit, multiple: p.lastMultiple });
    }
    return null;
  }

  /** Switch a position between manual and auto exits (Scout). Returns an error text or null. */
  setExitMode(id: string, mode: 'manual' | 'auto'): string | null {
    const p = this.find(id);
    if (!p) return 'no open position with that id';
    if (p.exitMode === mode) return null;
    p.exitMode = mode;
    // auto from now: the trailing stop starts from here, not from a peak seen while manual
    if (mode === 'auto') p.peakMultiple = Math.max(1, p.lastMultiple);
    this.ev.log(`[pos] ${label(p)} exit mode → ${mode}`);
    this.ev.onUpdate(p);
    return null;
  }

  /** Add a sell order (Scout). Returns an error text or null. */
  addSellOrder(id: string, spec: SellOrderSpec, by: string, now = Date.now()): string | null {
    const p = this.find(id);
    if (!p) return 'no open position with that id';
    const active = (p.sellOrders ?? []).filter((o) => o.status === 'active');
    if (active.length >= MAX_SELL_ORDERS) return `at most ${MAX_SELL_ORDERS} active sell orders`;
    if (spec.kind === 'time' && spec.atMs <= now) return 'the time is already past';
    if (spec.kind === 'price' && p.decimals === undefined) return 'price orders need the token decimals (not known for this position)';
    const o: SellOrder = { ...spec, id: randomUUID(), status: 'active', createdAt: now, by };
    // keep the last 20 (done / cancelled ones drop off first)
    p.sellOrders = [...(p.sellOrders ?? []), o].slice(-20);
    this.ev.log(`[pos] ${label(p)} sell ${orderText(o)} added by ${by}`);
    this.ev.onUpdate(p);
    return null;
  }

  cancelSellOrder(id: string, orderId: string): string | null {
    const p = this.find(id);
    if (!p) return 'no open position with that id';
    const o = p.sellOrders?.find((x) => x.id === orderId);
    if (!o) return 'no such sell order';
    if (o.status !== 'active') return `the order is already ${o.status}`;
    o.status = 'cancelled';
    this.ev.log(`[pos] ${label(p)} sell ${orderText(o)} cancelled`);
    this.ev.onUpdate(p);
    return null;
  }

  /** External emergency (launch checks saw the LP removed or the pool drained). */
  flag(token: Address, reason: string): void {
    if (this.holds(token)) this.external.set(token.toLowerCase(), reason); // every position in the token
  }

  private marking = false;

  async onHead(block: bigint): Promise<void> {
    this.heads++;
    this.head = block;
    // one mark at a time: a slow read skips heads instead of piling up
    if (!this.open.size || this.marking) return;
    this.marking = true;
    try {
      await this.mark(block);
    } finally {
      this.marking = false;
    }
  }

  private async mark(block: bigint): Promise<void> {
    const list = [...this.open.values()];
    const calls = list.flatMap((p) => [
      { address: p.pair, abi: PAIR, functionName: 'getReserves' },
      { address: p.token, abi: ERC20, functionName: 'totalSupply' },
    ]);
    let r: { status: 'success' | 'failure'; result?: unknown }[];
    try {
      // latest state, not pinned to `block`: heads come from the WS endpoint and the read node
      // rejects block-pinned calls ("invalid parameters"); latest is at most a block behind
      r = (await this.client.multicall({ contracts: calls as never, allowFailure: true })) as typeof r;
    } catch {
      this.readErrors++;
      return; // RPC blip: next head
    }
    const now = Date.now();
    list.forEach((p, i) => {
      const res = r[i * 2];
      if (res?.status !== 'success') return;
      const [r0, r1] = res.result as readonly [bigint, bigint, number];
      const supply = r[i * 2 + 1]?.status === 'success' ? (r[i * 2 + 1]!.result as bigint) : null;
      const [rt, rq] = p.tokenIs0 ? [r0, r1] : [r1, r0];
      this.marks++;

      // 1. fill an exit decided on an earlier block
      const pend = this.pending.get(p.id);
      if (pend && p.mode === 'LIVE') {
        this.liveFill(p, pend, rt, rq, block); // async: books when the receipt lands
      } else if (pend) {
        this.pending.delete(p.id);
        this.fill(p, pend, rt, rq, block, now);
        if (p.status !== 'open') return;
      }

      // honest paper: our real buy would have been the pool's first outside buy, and bait pools pull the
      // LP ~35 blocks after one (risk/poolFlow.ts); paper can't trigger that, so it is booked as pulled
      if (p.pullAfter !== undefined && p.assumedPullAt === undefined) p.assumedPullAt = block + BigInt(p.pullAfter);
      if (p.assumedPullAt !== undefined && block >= p.assumedPullAt && !this.pending.has(p.id)) {
        const pend: Pending = { qty: p.qtyOpen, reason: 'emergency', detail: 'LP pull assumed: entered as the first outside buyer (honest paper)', rungsHit: p.rungsHit, multiple: 0 };
        this.book(p, pend, p.qtyOpen, 0n, 0n, block, null, now);
        return;
      }

      // 2. mark
      const out = v2AmountOut(p.qtyOpen, rt, rq);
      const net = (out * BigInt(10_000 - p.sellTaxBps)) / 10_000n;
      const costOpen = (p.costWei * p.qtyOpen) / p.qty0;
      p.lastMultiple = costOpen > 0n ? Number(net) / Number(costOpen) : 0;
      const bnbUsd = this.cfg.bnbUsd?.() ?? 0;
      if (p.decimals !== undefined && rt > 0n && bnbUsd > 0) p.priceUsd = (Number(rq) / 1e18 / (Number(rt) / 10 ** p.decimals)) * bnbUsd;

      // 3. emergencies, then the exit rules
      const emergency =
        this.external.get(p.token) ??
        emergencyOf(
          { quote: rq, prevQuote: p.prevQuote, entryQuote: p.entryQuote, tokenReserve: rt, tokenSupply: supply },
          { blockDropPct: this.cfg.blockDropPct, fromEntryPct: this.cfg.fromEntryPct },
        );
      p.prevQuote = rq;
      if (!this.busy.has(p.id) && !this.liveBusy.has(p.id) && !this.pending.has(p.id)) {
        // manual exit mode: only emergencies; the owner sells by hand
        let orderId: string | undefined;
        let d: ExitDecision = p.exitMode === 'manual' ? (emergency ? decideExit(this.cfg, p, p.lastMultiple, now, emergency) : null) : decideExit(this.cfg, p, p.lastMultiple, now, emergency);
        // the owner's own sell orders: any exit mode, after emergencies, before the automatic rules
        const o = d?.reason === 'emergency' ? null : dueOrder(p.sellOrders, { now, multiple: p.lastMultiple, priceUsd: p.priceUsd ?? null });
        if (o) {
          o.status = 'done';
          o.firedAt = now;
          const qty = o.sellPct >= 100 ? p.qtyOpen : (p.qtyOpen * BigInt(o.sellPct)) / 100n;
          d = qty > 0n ? { sellQty: qty, reason: 'order', detail: orderText(o), rungsHit: p.rungsHit } : null;
          orderId = o.id;
          this.ev.onUpdate(p);
        }
        if (d && d.reason === 'emergency') {
          this.cfg.probes?.emergency(p, block, d.detail);
          this.ev.log(`[pos] ${label(p)} EMERGENCY: ${d.detail} → sell all next block`);
          this.pending.set(p.id, { ...d, qty: d.sellQty, multiple: p.lastMultiple });
        } else if (d) {
          this.planned(p, { qty: d.sellQty, reason: d.reason, detail: d.detail, rungsHit: d.rungsHit, multiple: p.lastMultiple, ...(orderId && { orderId }) });
        } else if (now - (this.lastSim.get(p.id) ?? 0) > (this.cfg.resimMs ?? 60_000)) {
          this.resim(p);
        }
      }
      p.peakMultiple = Math.max(p.peakMultiple, p.lastMultiple);
      if (now - (this.lastUpdate.get(p.id) ?? 0) > (this.cfg.updateMs ?? 5_000)) {
        this.lastUpdate.set(p.id, now);
        this.ev.onUpdate(p);
      }
    });
  }

  /** Planned exit: re-simulate the sell first; a failing sell = TRAPPED, never a blind retry. */
  private planned(p: Position, pend: Pending): void {
    this.busy.add(p.id);
    void this.sellSim(p, true)
      .then((sim) => {
        if (p.status !== 'open') return;
        if (!sim.ok && (sim.stage === 'sell' || sim.stage === 'approve')) {
          if (this.simFailed(p, sim)) return;
          // not confirmed yet: no sell now; a sell order that fired goes back to active for the next block
          const o = pend.orderId ? p.sellOrders?.find((x) => x.id === pend.orderId) : undefined;
          if (o && o.status === 'done') {
            o.status = 'active';
            delete o.firedAt;
          }
          return;
        }
        if (sim.ok) {
          p.sellTaxBps = sim.sellTaxBps;
          this.simFails.delete(p.id);
        }
        if (this.pending.get(p.id)?.reason === 'emergency') return; // an emergency came in meanwhile: it wins
        this.ev.log(`[pos] ${label(p)} ${pend.reason} (${pend.detail}) → sell ${pct(pend.qty, p.qty0)}% next block`);
        this.pending.set(p.id, pend);
      })
      .finally(() => this.busy.delete(p.id));
  }

  /** Periodic re-sim: catch a sell tax switched on, or sells blocked, while holding. */
  private resim(p: Position): void {
    this.busy.add(p.id);
    this.lastSim.set(p.id, Date.now());
    void this.sellSim(p, this.simFails.has(p.id))
      .then((sim) => {
        if (p.status !== 'open') return;
        if (!sim.ok) {
          if (sim.stage === 'sell' || sim.stage === 'approve') this.simFailed(p, sim);
          return;
        }
        this.simFails.delete(p.id);
        if (sim.sellTaxBps > this.cfg.maxSellTaxBps && sim.sellTaxBps > p.sellTaxBps) {
          this.external.set(p.token, `sell tax rose to ${sim.sellTaxBps / 100}%`);
        }
        p.sellTaxBps = sim.sellTaxBps;
      })
      .finally(() => this.busy.delete(p.id));
  }

  private sellSim(p: Position, fresh = false): Promise<RoundTrip> {
    // a small buy + full sell from a fresh address: same token code path as our exit
    const run = () => simulateRoundTrip(this.client, { router: this.cfg.router, wbnb: this.cfg.wbnb, token: p.token, sizeWei: p.costWei / 10n || 1n });
    return this.cfg.probes ? this.cfg.probes.sim(p, this.head, run, fresh) : run();
  }

  private fill(p: Position, pend: Pending, rt: bigint, rq: bigint, block: bigint, now: number): void {
    const qty = pend.qty > p.qtyOpen ? p.qtyOpen : pend.qty;
    const out = v2AmountOut(qty, rt, rq);
    const got = (out * BigInt(10_000 - p.sellTaxBps)) / 10_000n;
    this.book(p, pend, qty, got, 110_000n * this.gasPriceWei, block, null, now);
  }

  /**
   * LIVE exit: sell on-chain. minOut from this block's reserves minus the sell slippage (emergency:
   * any price). A failed attempt keeps the exit pending for the next head; after `maxAttempts`
   * the position is TRAPPED (tokens stay in the executor, the operator is alerted).
   */
  private liveFill(p: Position, pend: Pending, rt: bigint, rq: bigint, block: bigint): void {
    if (this.liveBusy.has(p.id)) return;
    if (!this.live) {
      // e.g. restarted with MODE=PAPER while a live position is open: never fake a fill, never trap
      if (!this.noLiveWarned.has(p.id)) this.ev.log(`[pos] ${label(p)} LIVE exit pending but the engine has no live seller (MODE=PAPER?): sell it manually or restart with MODE=LIVE`);
      this.noLiveWarned.add(p.id);
      return;
    }
    const all = pend.qty >= p.qtyOpen;
    const qty = all ? p.qtyOpen : pend.qty;
    const emergency = pend.reason === 'emergency';
    const expected = (v2AmountOut(qty, rt, rq) * BigInt(10_000 - p.sellTaxBps)) / 10_000n;
    const minOut = emergency ? 1n : (expected * BigInt(10_000 - this.live.sellSlippageBps)) / 10_000n || 1n;
    this.liveBusy.add(p.id);
    const sentAt = Date.now();
    this.ev.log(`[pos] ${label(p)} LIVE ${emergency ? 'emergency ' : ''}sell ${all ? 'all' : `${pct(qty, p.qty0)}%`} (${pend.reason}) minOut ${minOut} wei`);
    void this.live
      .sell({ token: p.token, pair: p.pair, amount: all ? 0n : qty, minOut, emergency, head: block, ...(p.lotIds?.length && { lotIds: p.lotIds.map((x) => BigInt(x)), of: p.qtyOpen }) })
      .then((f) => {
        this.ev.onSellAttempt?.({
          id: randomUUID(), position: p, attempt: (this.liveAttempts.get(p.id) ?? 0) + 1, emergency, reason: pend.reason,
          expectedWei: expected, minOut, qty, at: sentAt, fill: f,
        });
        if (p.status !== 'open') return;
        if (f.ok) {
          this.liveAttempts.delete(p.id);
          if (this.pending.get(p.id) === pend) this.pending.delete(p.id);
          this.book(p, pend, qty, f.amountOut ?? 0n, f.gasUsed * f.gasPriceWei, f.block, f.hash, Date.now());
          return;
        }
        const n = (this.liveAttempts.get(p.id) ?? 0) + 1;
        this.liveAttempts.set(p.id, n);
        this.ev.log(`[pos] ${label(p)} LIVE sell failed (${n}/${this.live!.maxAttempts}) at ${f.stage}: ${f.error}`);
        if (n >= this.live!.maxAttempts) this.trap(p, `live sell failed ${n}× (${f.stage}: ${f.error})`.slice(0, 150));
      })
      .catch((e: Error) => this.ev.log(`[pos] ${label(p)} LIVE sell error: ${e.message}`))
      .finally(() => this.liveBusy.delete(p.id));
  }

  private book(p: Position, pend: Pending, qty: bigint, got: bigint, gas: bigint, block: bigint, txHash: Hex | null, now: number): void {
    p.qtyOpen -= qty;
    p.proceedsWei += got;
    p.gasWei += gas;
    p.rungsHit = Math.max(p.rungsHit, pend.rungsHit);
    const costPart = (p.costWei * qty) / p.qty0;
    this.ev.onTrade(p, {
      id: randomUUID(),
      positionId: p.id,
      side: 'sell',
      qty,
      quoteWei: got,
      gasWei: gas,
      pricePerToken: qty > 0n ? Number(got) / Number(qty) : 0,
      multiple: costPart > 0n ? Number(got) / Number(costPart) : null,
      block,
      reason: pend.reason,
      detail: pend.detail,
      at: now,
      txHash,
    });
    if (p.qtyOpen <= 0n || (pend.reason !== 'take-profit' && pend.reason !== 'manual' && pend.reason !== 'order')) {
      p.qtyOpen = 0n;
      this.close(p, 'closed', `${pend.reason}: ${pend.detail}`);
    } else {
      this.ev.onUpdate(p);
    }
  }

  /** A failed sell sim: TRAPPED once `trapAfterFails` fail in a row (true), else counted and logged (false). */
  private simFailed(p: Position, sim: { stage: string; error: string }): boolean {
    const n = (this.simFails.get(p.id) ?? 0) + 1;
    const need = Math.max(1, this.cfg.trapAfterFails ?? 1);
    if (n >= need) {
      this.simFails.delete(p.id);
      this.trap(p, `${sim.stage} failed${need > 1 ? ` ${n}x in a row` : ''}: ${sim.error}`);
      return true;
    }
    this.simFails.set(p.id, n); // the next periodic check (resimMs later) runs a fresh sim, never the shared cached one
    this.ev.log(`[pos] ${label(p)} sell check failed (${n}/${need}), not trapped yet: ${sim.stage}: ${sim.error.slice(0, 100)}`);
    return false;
  }

  private trap(p: Position, why: string): void {
    this.ev.log(`[pos] ${label(p)} TRAPPED: ${why}`);
    this.close(p, 'trapped', `trapped: ${why}`.slice(0, 160));
  }

  private close(p: Position, status: PositionStatus, reason: string): void {
    p.status = status;
    p.exitReason = reason;
    p.closedAt = Date.now();
    this.open.delete(p.id);
    this.pending.delete(p.id);
    if (!this.holds(p.token)) this.external.delete(p.token); // the token's emergency stays while another position holds it
    this.lastSim.delete(p.id);
    this.lastUpdate.delete(p.id);
    this.liveAttempts.delete(p.id);
    this.simFails.delete(p.id);
    const pnl = pnlOf(p);
    this.ev.log(`[pos] ${label(p)} ${status.toUpperCase()} pnl ${(Number(pnl) / 1e18).toFixed(6)} BNB (${reason})`);
    this.ev.onUpdate(p);
    this.ev.onClose(p);
  }
}

const label = (p: Position) => `${p.symbol ?? p.token.slice(0, 10)} [${p.profile}]`;
const pct = (a: bigint, b: bigint) => (b > 0n ? Number((a * 100n) / b) : 0);
