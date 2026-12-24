/**
 * User book: who the executor trades for, and how much each one's next trade pulls.
 *
 * Users join on-chain (approve USDT, configure(risk), send BNB) — nothing to register with us. The book:
 *   1. indexes every address that ever emitted AccountSet (from EB_DEPLOY_BLOCK, then incrementally);
 *   2. reads nextTradeSize(user) for each one: the USDT the contract would pull right now, or why not
 *      (inactive, no gas credit, below the 10 USDT floor, allowance, daily cap);
 *   3. plans lots: buyFor needs users strictly ascending by address, at most EB_LOT_MAX_USERS and
 *      EB_LOT_MAX_USDT per lot, EB_MAX_LOTS_PER_LAUNCH per launch. When not everyone fits, the starting
 *      user rotates every launch so nobody is always first (best price) or always left out.
 *
 * The contract re-checks everything at execution time and skips (never reverts for) a user whose state
 * changed since the last refresh, so a stale book costs a Skipped event, never a wrong pull.
 */
import { EB_EXECUTOR_ABI } from '@lh/chain';
import { getAddress, parseAbiItem, type Address, type PublicClient } from 'viem';

export type Candidate = { user: Address; usdt: bigint };
export type Lot = { users: Address[]; usdt: bigint };
export type SkipCount = Record<string, number>;

export type LotLimits = { maxUsers: number; maxUsdtWei: bigint; maxLots: number };

const ACCOUNT_SET = parseAbiItem('event AccountSet(address indexed user, uint16 riskBps, uint16 maxTradesPerDay, bool active)');
export const SKIP: Record<number, string> = { 1: 'inactive', 2: 'no-gas-credit', 3: 'low-balance', 4: 'allowance', 5: 'daily-cap', 7: 'too-soon' };

/** Address order the contract checks (`u <= prev` reverts): numeric, which equals lowercase-hex order. */
export const byAddress = (a: Address, b: Address): number => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * Split eligible users into lots for one launch. `rotation` picks who goes first; each lot is sorted
 * ascending for the contract. A user whose own trade is above the per-lot USDT cap still gets a lot of
 * their own (the cap bounds how much we add to a lot, not a single user's chosen risk).
 */
export function planLots(cands: Candidate[], lim: LotLimits, rotation = 0): Lot[] {
  const eligible = cands.filter((c) => c.usdt > 0n).sort((a, b) => byAddress(a.user, b.user));
  if (eligible.length === 0) return [];
  const start = ((rotation % eligible.length) + eligible.length) % eligible.length;
  const order = [...eligible.slice(start), ...eligible.slice(0, start)];
  const lots: Lot[] = [];
  let cur: Lot = { users: [], usdt: 0n };
  for (const c of order) {
    const full = cur.users.length >= lim.maxUsers || (cur.users.length > 0 && cur.usdt + c.usdt > lim.maxUsdtWei);
    if (full) {
      lots.push(cur);
      if (lots.length >= lim.maxLots) break;
      cur = { users: [], usdt: 0n };
    }
    cur.users.push(c.user);
    cur.usdt += c.usdt;
  }
  if (lots.length < lim.maxLots && cur.users.length > 0) lots.push(cur);
  for (const l of lots) l.users.sort(byAddress);
  return lots;
}

/** USDT (18 decimals) → BNB wei at the USDT/WBNB pair's reserves. */
export const usdtToBnb = (usdt: bigint, p: { rUsdt: bigint; rWbnb: bigint }): bigint => (p.rUsdt === 0n ? 0n : (usdt * p.rWbnb) / p.rUsdt);
export const bnbToUsdt = (bnb: bigint, p: { rUsdt: bigint; rWbnb: bigint }): bigint => (p.rWbnb === 0n ? 0n : (bnb * p.rUsdt) / p.rWbnb);

/**
 * minTokensPerUsdt for buyFor (1e18-scaled) from a round-trip sim at `simWei` BNB that gave `simTokens`:
 * tokens per BNB × BNB per USDT × (1 − slippage). The contract checks out ≥ usdtIn × this / 1e18.
 */
export function minTokensPerUsdt(simTokens: bigint, simWei: bigint, price: { rUsdt: bigint; rWbnb: bigint }, slippageBps: number): bigint {
  if (simWei === 0n || price.rUsdt === 0n) return 1n;
  const perUsdt = (simTokens * price.rWbnb * 10n ** 18n) / (simWei * price.rUsdt);
  const min = (perUsdt * BigInt(10_000 - slippageBps)) / 10_000n;
  return min > 0n ? min : 1n;
}

const PAIR_ABI = [parseAbiItem('function getReserves() view returns (uint112, uint112, uint32)')] as const;

export type UserBookOptions = {
      client: PublicClient;
      executor: Address;
      wbnb: Address;
      deployBlock: bigint;
      limits: LotLimits;
      refreshSec: number;
      log: (m: string) => void;
      /** getLogs range per request (public RPCs cap it) */
      logChunk?: bigint;
      /**
       * Durable index (MariaDB). Public RPCs keep logs for ~37 h (publicnode) and then answer old ranges
       * with an EMPTY result, not an error: rescanning from the deploy block after a restart would silently
       * drop every older user. With a store, a restart resumes from the saved block.
       */
      store?: { load(): Promise<{ users: string[]; scannedTo: string } | null>; save(v: { users: string[]; scannedTo: string }): Promise<void> };
      /** warn when a scan starts this many blocks behind the head (likely pruned on public RPCs) */
      prunedWarnBlocks?: bigint;
};

export class UserBook {
  private users = new Set<Address>();
  private scannedTo = -1n;
  private loaded = false;
  private savedAt = 0;
  private cands: Candidate[] = [];
  private skips: SkipCount = {};
  private rotation = 0;
  private price = { rUsdt: 0n, rWbnb: 0n };
  private pair?: Address;
  private usdt?: Address;
  private timer?: NodeJS.Timeout;
  refreshedAt = 0;

  constructor(private readonly o: UserBookOptions) {}

  start(): void {
    const tick = () => void this.refresh().catch((e) => this.o.log(`[users] refresh failed: ${(e as Error).message.split('\n')[0]}`));
    tick();
    this.timer = setInterval(tick, this.o.refreshSec * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    const c = this.o.client;
    if (!this.pair) {
      const [pair, usdt] = await Promise.all([
        c.readContract({ address: this.o.executor, abi: EB_EXECUTOR_ABI, functionName: 'USDT_WBNB_PAIR' }),
        c.readContract({ address: this.o.executor, abi: EB_EXECUTOR_ABI, functionName: 'USDT' }),
      ]);
      this.pair = getAddress(pair);
      this.usdt = getAddress(usdt);
    }
    await this.index();
    const [cands, skips] = await this.sizes([...this.users]);
    const [r0, r1] = await c.readContract({ address: this.pair, abi: PAIR_ABI, functionName: 'getReserves' });
    const usdtIs0 = this.usdt!.toLowerCase() < this.o.wbnb.toLowerCase();
    this.price = usdtIs0 ? { rUsdt: r0, rWbnb: r1 } : { rUsdt: r1, rWbnb: r0 };
    this.cands = cands;
    this.skips = skips;
    this.refreshedAt = Date.now();
  }

  /** New AccountSet emitters since the last scan. */
  private async index(): Promise<void> {
    const c = this.o.client;
    const head = await c.getBlockNumber({ cacheTime: 0 }); // viem caches the head ~4s; a stale head skips fresh AccountSet logs
    if (!this.loaded && this.o.store) {
      const saved = await this.o.store.load(); // throws when the DB is down: retried next tick, never a blind rescan
      if (saved) {
        for (const u of saved.users) this.users.add(getAddress(u));
        this.scannedTo = BigInt(saved.scannedTo);
      }
    }
    this.loaded = true;
    let from = this.scannedTo < 0n ? this.o.deployBlock : this.scannedTo + 1n;
    const warn = this.o.prunedWarnBlocks ?? 250_000n;
    if (head - from > warn) this.o.log(`[users] scanning from block ${from}, ${head - from} blocks behind: public RPCs may have pruned these logs (users who joined then would be missed)`);
    const before = this.scannedTo;
    const count = this.users.size;
    const chunk = this.o.logChunk ?? 5_000n;
    while (from <= head) {
      const to = from + chunk - 1n < head ? from + chunk - 1n : head;
      const logs = await c.getLogs({ address: this.o.executor, event: ACCOUNT_SET, fromBlock: from, toBlock: to });
      for (const l of logs) if (l.args.user) this.users.add(getAddress(l.args.user));
      this.scannedTo = to;
      from = to + 1n;
    }
    // new users at once; otherwise the scan position about once a minute (a restart rescans at most that much)
    if (this.o.store && (this.users.size !== count || (this.scannedTo !== before && Date.now() - this.savedAt > 60_000))) {
      this.savedAt = Date.now();
      await this.o.store.save({ users: [...this.users], scannedTo: this.scannedTo.toString() }).catch((e) => this.o.log(`[users] index save failed: ${(e as Error).message.split('\n')[0]}`));
    }
  }

  private async sizes(users: Address[]): Promise<[Candidate[], SkipCount]> {
    const out: Candidate[] = [];
    const skips: SkipCount = {};
    const c = this.o.client;
    const BATCH = 200;
    for (let i = 0; i < users.length; i += BATCH) {
      const part = users.slice(i, i + BATCH);
      const res = await Promise.all(
        part.map((u) =>
          c.readContract({ address: this.o.executor, abi: EB_EXECUTOR_ABI, functionName: 'nextTradeSize', args: [u] }).catch(() => null),
        ),
      );
      res.forEach((r, k) => {
        if (!r) return void (skips['read-failed'] = (skips['read-failed'] ?? 0) + 1);
        const [amount, skip] = r;
        if (skip === 0 && amount > 0n) out.push({ user: part[k]!, usdt: amount });
        else {
          const why = SKIP[skip] ?? `skip-${skip}`;
          skips[why] = (skips[why] ?? 0) + 1;
        }
      });
    }
    return [out, skips];
  }

  /** Lots for the next launch (does not advance the rotation: call `used()` once a buy was sent). */
  nextLots(): Lot[] {
    return planLots(this.cands, this.o.limits, this.rotation);
  }

  /** One member's own lot (a member buy), or none when they are not eligible right now. */
  lotsFor(user: Address): Lot[] {
    const u = user.toLowerCase();
    return planLots(this.cands.filter((c) => c.user.toLowerCase() === u), this.o.limits, 0);
  }

  /** Advance the rotation after a launch was traded, so the next launch starts with other users. */
  used(): void {
    this.rotation += this.o.limits.maxUsers;
  }

  /** BNB-equivalent of the next launch's total buy (0 = nobody eligible). */
  nextTotalWei(): bigint {
    const usdt = this.nextLots().reduce((s, l) => s + l.usdt, 0n);
    return usdtToBnb(usdt, this.price);
  }

  get pairPrice(): { rUsdt: bigint; rWbnb: bigint } {
    return this.price;
  }

  summary(): { users: number; eligible: number; eligibleUsdt: number; skips: SkipCount; refreshedAt: number } {
    return {
      users: this.users.size,
      eligible: this.cands.length,
      eligibleUsdt: Number(this.cands.reduce((s, c) => s + c.usdt, 0n)) / 1e18,
      skips: this.skips,
      refreshedAt: this.refreshedAt,
    };
  }
}
