/**
 * Holders at entry (Phase 4): who owns the supply when we would buy, rebuilt from the token's Transfer
 * logs alone (works for live entries and for the backfill of past launches; no historical state).
 *
 *   liquidity block = the first block in which tokens move into the pool (the LP add);
 *   bundled buyers  = wallets the pool sent tokens to in that same block (snipers packed with the LP add)
 *                     and in the 2 blocks after it;
 *   early holders   = wallets that already held tokens before the liquidity block (team / curve buyers),
 *                     and their share at entry;
 *   insiders        = creator, LP adder, funder, deployer (when known);
 *   top 1 / top 10  = largest holders, leaving out the pool, burn addresses, lockers, the token itself
 *                     and the launchpad contract.
 * Shares are basis points of the supply minted in the logs (or `supply` when given and larger).
 */
import type { Address, Hex } from '@lh/shared';
import type { PublicClient } from 'viem';

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex;
const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';
const PINKLOCK = '0x407993575c91ce7643a4d4ccacc9a98c36ee1bbe';

export type Transfer = { block: number; from: string; to: string; value: bigint };

export type HolderFeatures = {
  /** Block of the LP add (null = no transfer into the pool in the logs). */
  liqBlock: number | null;
  /** Blocks from the LP add to the entry block. */
  ageBlocks: number | null;
  holders: number;
  top1Bps: number;
  top10Bps: number;
  insiderBps: number;
  earlyHolders: number;
  earlyBps: number;
  selfBps: number;
  launcherBps: number;
  poolBps: number;
  burnedBps: number;
  /** Distinct wallets that bought from the pool in the LP block / in the LP block + 2. */
  sameBlockBuyers: number;
  sameBlockBuyBps: number;
  first3Buyers: number;
  first3BuyBps: number;
  buys: number;
  sells: number;
  /** The first mint was not in the log window: supply and early holders may be incomplete. */
  partial: boolean;
};

const bps = (part: bigint, whole: bigint) => (whole <= 0n ? 0 : Number((part * 10_000n) / whole));

export function holderFeatures(
  logs: Transfer[],
  ctx: { token: string; pool: string; atBlock: number; launcher?: string | null; insiders?: (string | null | undefined)[]; supply?: bigint | null },
): HolderFeatures {
  const token = ctx.token.toLowerCase();
  const pool = ctx.pool.toLowerCase();
  const launcher = ctx.launcher?.toLowerCase() ?? null;
  const insiders = new Set((ctx.insiders ?? []).filter((x): x is string => !!x).map((x) => x.toLowerCase()));
  const excluded = new Set([pool, ZERO, DEAD, PINKLOCK, token, ...(launcher ? [launcher] : [])]);

  const bal = new Map<string, bigint>();
  const add = (a: string, v: bigint) => bal.set(a, (bal.get(a) ?? 0n) + v);
  let minted = 0n;
  let burnedToZero = 0n;
  let liqBlock: number | null = null;
  let early: Set<string> | null = null;
  const sameBlock = new Map<string, bigint>();
  const first3 = new Map<string, bigint>();
  let buys = 0;
  let sells = 0;
  const sawMint = logs.some((t) => t.from === ZERO);

  for (const t of logs) {
    if (t.block > ctx.atBlock) break;
    const from = t.from.toLowerCase();
    const to = t.to.toLowerCase();
    if (liqBlock === null && to === pool && from !== ZERO) {
      liqBlock = t.block;
      early = new Set([...bal].filter(([a, v]) => v > 0n && !excluded.has(a)).map(([a]) => a));
    }
    if (from === ZERO) minted += t.value;
    else add(from, -t.value);
    if (to === ZERO) burnedToZero += t.value;
    else add(to, t.value);

    if (liqBlock !== null && from === pool && !excluded.has(to)) {
      buys++;
      if (t.block === liqBlock) sameBlock.set(to, (sameBlock.get(to) ?? 0n) + t.value);
      if (t.block <= liqBlock + 2) first3.set(to, (first3.get(to) ?? 0n) + t.value);
    }
    if (liqBlock !== null && to === pool && t.block > liqBlock && !excluded.has(from)) sells++;
  }

  const supply = (() => {
    const fromLogs = minted - burnedToZero;
    return ctx.supply && ctx.supply > fromLogs ? ctx.supply : fromLogs;
  })();
  const holders = [...bal].filter(([a, v]) => v > 0n && !excluded.has(a)).sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0));
  const sum = (xs: Iterable<bigint>) => [...xs].reduce((s, v) => s + (v > 0n ? v : 0n), 0n);
  const of = (a: string) => bal.get(a) ?? 0n;
  const earlyNow = early ? sum([...early].map(of)) : 0n;

  return {
    liqBlock,
    ageBlocks: liqBlock === null ? null : ctx.atBlock - liqBlock,
    holders: holders.length,
    top1Bps: bps(holders[0]?.[1] ?? 0n, supply),
    top10Bps: bps(sum(holders.slice(0, 10).map(([, v]) => v)), supply),
    insiderBps: bps(sum([...insiders].filter((a) => !excluded.has(a)).map(of)), supply),
    earlyHolders: early?.size ?? 0,
    earlyBps: bps(earlyNow, supply),
    selfBps: bps(of(token), supply),
    launcherBps: launcher ? bps(of(launcher), supply) : 0,
    poolBps: bps(of(pool), supply),
    burnedBps: bps(of(DEAD) + burnedToZero, supply + burnedToZero),
    sameBlockBuyers: sameBlock.size,
    sameBlockBuyBps: bps(sum(sameBlock.values()), supply),
    first3Buyers: first3.size,
    first3BuyBps: bps(sum(first3.values()), supply),
    buys,
    sells,
    partial: !sawMint,
  };
}

type RawLog = { blockNumber: Hex; topics: Hex[]; data: Hex };

/** Transfer logs of `token` in [from, to], split in halves when the RPC refuses the range. */
export async function fetchTransfers(c: Pick<PublicClient, 'request'>, token: Address, from: bigint, to: bigint, depth = 0): Promise<Transfer[]> {
  try {
    const logs = (await c.request({
      method: 'eth_getLogs',
      params: [{ address: token, topics: [TRANSFER_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as never)) as RawLog[];
    return logs.filter((l) => l.topics.length >= 3).map(decode);
  } catch (e) {
    if (depth >= 4 || to - from < 200n) throw e;
    const mid = (from + to) / 2n;
    return [...(await fetchTransfers(c, token, from, mid, depth + 1)), ...(await fetchTransfers(c, token, mid + 1n, to, depth + 1))];
  }
}

function decode(l: RawLog): Transfer {
  return {
    block: Number(BigInt(l.blockNumber)),
    from: `0x${l.topics[1]!.slice(26)}`,
    to: `0x${l.topics[2]!.slice(26)}`,
    value: l.data && l.data.length > 2 ? BigInt(l.data.slice(0, 66)) : 0n,
  };
}
