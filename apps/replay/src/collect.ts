/**
 * Phase 8 collector: for every recorded V2/WBNB launch, fetch the pool's Sync events from the launch
 * block for HORIZON blocks and keep the last reserves of each block (data/replay/paths, git-ignored).
 * Uses an RPC that serves eth_getLogs over ranges (BNB's dataseed refuses them; publicnode works).
 *
 *   pnpm --filter @lh/replay collect            # all launches old enough to have a full path
 */
import { createPool } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import { hasPath, loadLaunches, savePath, WBNB } from './data';

const RPC = process.env.REPLAY_RPC_URL ?? 'https://bsc-rpc.publicnode.com';
const HORIZON = Number(process.env.REPLAY_HORIZON_BLOCKS ?? 9_000); // ≈ 67 min at 0.45 s: covers the 60 min max hold
const CHUNK = 5_000;
const CONCURRENCY = Number(process.env.REPLAY_CONCURRENCY ?? 3);
const BLOCK_MS = 450;
const SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1';

let id = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      const j = (await res.json()) as { result?: T; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      return j.result as T;
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1_000 * attempt));
    }
  }
}

const hex = (n: number) => `0x${n.toString(16)}`;

async function collect(l: { id: string; pool: string; token: string; block: number }): Promise<number> {
  const tokenIs0 = BigInt(l.token) < BigInt(WBNB);
  const last = new Map<number, [string, string]>();
  for (let from = l.block; from <= l.block + HORIZON; from += CHUNK) {
    const to = Math.min(from + CHUNK - 1, l.block + HORIZON);
    const logs = await rpc<{ blockNumber: string; logIndex: string; data: string }[]>('eth_getLogs', [
      { fromBlock: hex(from), toBlock: hex(to), address: l.pool, topics: [SYNC] },
    ]);
    logs.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
    for (const g of logs) {
      const r0 = BigInt(`0x${g.data.slice(2, 66)}`);
      const r1 = BigInt(`0x${g.data.slice(66, 130)}`);
      const [rt, rq] = tokenIs0 ? [r0, r1] : [r1, r0];
      last.set(Number(BigInt(g.blockNumber)) - l.block, [rt.toString(), rq.toString()]);
    }
  }
  const points = [...last.entries()].sort((a, b) => a[0] - b[0]).map(([b, [rt, rq]]) => [b, rt, rq] as [number, string, string]);
  // a real launch always has at least its liquidity Sync; none = outside the RPC's log window (publicnode
  // keeps roughly the last 10-14 h): don't save, so the launch is not mistaken for collected
  if (!points.length) throw new Error('no Sync logs (older than the RPC log window?)');
  savePath({ launchId: l.id, pool: l.pool, token: l.token, tokenIs0, from: l.block, to: l.block + HORIZON, points });
  return points.length;
}

const pool = createPool(loadDbConfig());
try {
  const all = await loadLaunches(pool);
  const head = Number(BigInt(await rpc<string>('eth_blockNumber', [])));
  const ready = all.filter((l) => l.block + HORIZON <= head && !hasPath(l.pool));
  const pending = all.filter((l) => l.block + HORIZON > head).length;
  console.log(`[collect] ${all.length} V2/WBNB launches · ${ready.length} to fetch · ${all.length - ready.length - pending} already have a path · ${pending} too recent (< ${Math.round((HORIZON * BLOCK_MS) / 60_000)} min)`);
  let done = 0;
  let points = 0;
  let failed = 0;
  const queue = [...ready];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let l = queue.shift(); l; l = queue.shift()) {
        try {
          points += await collect(l);
        } catch (e) {
          failed++;
          console.log(`[collect] ${l.pool} failed: ${(e as Error).message.slice(0, 120)}`);
        }
        if (++done % 25 === 0) console.log(`[collect] ${done}/${ready.length} · ${points} block points`);
      }
    }),
  );
  console.log(`[collect] done: ${done - failed} paths, ${points} block points, ${failed} failed`);
} finally {
  await pool.end();
}
