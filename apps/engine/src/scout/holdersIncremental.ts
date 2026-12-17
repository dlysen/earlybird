/**
 * Holder book for Scout tokens: running balances from Transfer logs, fetched incrementally (only the
 * blocks since the last check) and kept in a key-value store (Redis), so a 30-day-old token is indexed
 * once and each re-check costs a few eth_getLogs calls.
 *
 * Start block = the pair's creation minus a margin (tokens are usually minted shortly before the LP
 * add). If the first mint is not in the window the supply shares use totalSupply anyway, but balances
 * of wallets that never moved since are missing: `partial` says so and the holders gate stays pending
 * only when nothing at all was indexed.
 *
 * Excluded from holders: the pool, zero / dead, PinkLock, the token itself.
 */
import type { Address } from '@lh/shared';
import type { PublicClient } from 'viem';
import { fetchTransfers, type Transfer } from '../risk/holders';

const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';
const PINKLOCK = '0x407993575c91ce7643a4d4ccacc9a98c36ee1bbe';

export type KV = { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<unknown> };

export type HolderState = { from: number; last: number; balances: Record<string, string> };

export type HolderStats = { holders: number; top10Bps: number; insiderBps: number; partial: boolean; indexedTo: number; complete: boolean };

/** Apply transfers to a balance map (in place). */
export function applyTransfers(balances: Map<string, bigint>, logs: Transfer[]): void {
  for (const t of logs) {
    if (t.value === 0n) continue;
    const from = t.from.toLowerCase();
    const to = t.to.toLowerCase();
    if (from !== ZERO) balances.set(from, (balances.get(from) ?? 0n) - t.value);
    balances.set(to, (balances.get(to) ?? 0n) + t.value);
  }
}

/** Holder count, top-10 share and insider share from balances; shares are bps of `supply`. */
export function holderStats(balances: Map<string, bigint>, ctx: { token: string; pool: string; supply: bigint; insiders?: (string | null | undefined)[] }): Omit<HolderStats, 'indexedTo' | 'complete' | 'partial'> {
  const skip = new Set([ZERO, DEAD, PINKLOCK, ctx.token.toLowerCase(), ctx.pool.toLowerCase()]);
  const insiders = new Set((ctx.insiders ?? []).filter((x): x is string => !!x).map((x) => x.toLowerCase()));
  const held: bigint[] = [];
  let insider = 0n;
  for (const [a, b] of balances) {
    if (b <= 0n || skip.has(a)) continue;
    held.push(b);
    if (insiders.has(a)) insider += b;
  }
  held.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const top10 = held.slice(0, 10).reduce((s, b) => s + b, 0n);
  const bps = (x: bigint) => (ctx.supply > 0n ? Number((x * 10_000n) / ctx.supply) : 0);
  return { holders: held.length, top10Bps: bps(top10), insiderBps: bps(insider) };
}

export class HolderIndex {
  calls = 0;

  constructor(
    private readonly client: Pick<PublicClient, 'request'>,
    private readonly kv: KV,
    private readonly opts: { chunk?: number; maxChunksPerRun?: number } = {},
  ) {}

  private key = (token: string) => `lh:scout:holders:${token.toLowerCase()}`;

  /**
   * Index up to `maxChunksPerRun` chunks of new blocks, save, and return the stats (null = nothing
   * indexed yet). `complete` = caught up with `head`.
   */
  async update(a: {
    token: Address;
    pool: string;
    startBlock: bigint;
    head: bigint;
    supply: bigint;
    insiders?: (string | null | undefined)[];
    /**
     * A saved index starting up to this many blocks after `startBlock` is kept (the start is an estimate from
     * the pool's age and drifts a few blocks each check; re-indexing from scratch loses what the RPC has pruned).
     */
    startTolerance?: bigint;
  }): Promise<HolderStats | null> {
    const chunk = BigInt(this.opts.chunk ?? 9_000);
    const raw = await this.kv.get(this.key(a.token)).catch(() => null);
    let st: HolderState | null = null;
    try {
      st = raw ? (JSON.parse(raw) as HolderState) : null;
    } catch {
      st = null;
    }
    if (!st || st.from > Number(a.startBlock + (a.startTolerance ?? 0n))) st = { from: Number(a.startBlock), last: Number(a.startBlock) - 1, balances: {} };
    const balances = new Map<string, bigint>(Object.entries(st.balances).map(([k, v]) => [k, BigInt(v)]));
    let next = BigInt(st.last) + 1n;
    let runs = 0;
    while (next <= a.head && runs < (this.opts.maxChunksPerRun ?? 60)) {
      const to = next + chunk - 1n < a.head ? next + chunk - 1n : a.head;
      this.calls++;
      const logs = await fetchTransfers(this.client, a.token, next, to);
      applyTransfers(balances, logs);
      st.last = Number(to);
      next = to + 1n;
      runs++;
    }
    // keep only non-zero balances
    const out: Record<string, string> = {};
    for (const [k, v] of balances) if (v !== 0n) out[k] = v.toString();
    st.balances = out;
    await this.kv.set(this.key(a.token), JSON.stringify(st)).catch(() => {});
    if (st.last < st.from) return null;
    // minted supply seen in the logs vs totalSupply: under 90% = the first mint was before the window
    let minted = 0n;
    for (const v of balances.values()) if (v > 0n) minted += v;
    const s = holderStats(balances, { token: a.token, pool: a.pool, supply: a.supply, insiders: a.insiders });
    return { ...s, partial: a.supply > 0n && minted * 10n < a.supply * 9n, indexedTo: st.last, complete: BigInt(st.last) >= a.head };
  }
}
