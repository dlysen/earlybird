/**
 * Who is behind a launch (red flags, docs/red-flags-study.md):
 *   - LP adder = sender of the liquidity tx we detected;
 *   - creator  = sender of the token's creation tx, found as the tx of its first mint
 *                (Transfer from 0x0); launcher = the contract that tx called (null = plain deploy);
 *   - funder   = who first sent BNB to the creator: binary search on its balance, then the block's
 *                txs. Needs historical state, which public RPC keeps for ~10k blocks (~75 min);
 *                launches are created a median of 4 blocks before liquidity, so that is enough.
 * Off the hot path; every step can fail on its own (null), never throws.
 */
import type { Address, Hex, PublicClient } from 'viem';

export type Origin = {
  creator: Address | null;
  launcher: Address | null;
  lpAdder: Address | null;
  funder: Address | null;
  createBlock: bigint | null;
  /** why the funder is unknown: 'funded-earlier' (outside the state window), 'internal', 'error' */
  funderNote: string | null;
};

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex;
const ZERO_TOPIC = `0x${'0'.repeat(64)}` as Hex;
const lower = (a: string | null | undefined) => (a ? (a.toLowerCase() as Address) : null);

export type OriginOptions = {
  /** how far back from the liquidity block the creation mint is searched */
  logLookback?: bigint;
  /** how far back the funding is searched (must stay inside the RPC's state window) */
  fundLookback?: bigint;
};

export async function traceOrigin(
  c: PublicClient,
  l: { token: Address; txHash?: Hex | undefined },
  o: OriginOptions = {},
): Promise<Origin> {
  const out: Origin = { creator: null, launcher: null, lpAdder: null, funder: null, createBlock: null, funderNote: null };
  let lpBlock: bigint | null = null;
  if (l.txHash) {
    const t = await c.getTransaction({ hash: l.txHash }).catch(() => null);
    if (t) {
      out.lpAdder = lower(t.from);
      lpBlock = t.blockNumber ?? null;
    }
  }
  const head = await c.getBlockNumber().catch(() => null);
  const to = lpBlock ?? head;
  if (to === null) return out;

  const logs = await c
    .request({
      method: 'eth_getLogs',
      params: [{ address: l.token, topics: [TRANSFER, ZERO_TOPIC], fromBlock: `0x${(to - (o.logLookback ?? 9000n)).toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as never)
    .catch(() => null) as { transactionHash: Hex; blockNumber: Hex }[] | null;
  const first = logs?.[0];
  if (first) {
    const t = await c.getTransaction({ hash: first.transactionHash }).catch(() => null);
    if (t) {
      out.creator = lower(t.from);
      out.launcher = lower(t.to);
      out.createBlock = BigInt(first.blockNumber);
    }
  }

  const wallet = out.creator ?? out.lpAdder;
  const until = out.createBlock ?? to;
  if (!wallet || head === null) return out;
  try {
    let lo = until - (o.fundLookback ?? 3000n);
    const floor = head - 9000n; // public RPC state window
    if (lo < floor) lo = floor;
    if (lo >= until) return { ...out, funderNote: 'funded-earlier' };
    if ((await c.getBalance({ address: wallet, blockNumber: lo })) > 0n) return { ...out, funderNote: 'funded-earlier' };
    let hi = until;
    while (hi - lo > 1n) {
      const m = (lo + hi) / 2n;
      if ((await c.getBalance({ address: wallet, blockNumber: m })) > 0n) hi = m;
      else lo = m;
    }
    const b = await c.getBlock({ blockNumber: hi, includeTransactions: true });
    const t = b.transactions.find((x) => typeof x !== 'string' && x.to?.toLowerCase() === wallet);
    if (t && typeof t !== 'string') out.funder = lower(t.from);
    else out.funderNote = 'internal';
  } catch {
    out.funderNote = 'error';
  }
  return out;
}
