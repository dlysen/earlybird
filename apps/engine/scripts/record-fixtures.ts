/**
 * Records real BSC mainnet logs as decoder fixtures (apps/engine/src/discovery/__fixtures__/*.json).
 * Finds one recent example per source automatically, saves every log of that tx (raw hex, as
 * eth_subscribe delivers them). Re-run to refresh; tests only need the JSON.
 *
 *   pnpm --filter @lh/engine record-fixtures
 */
import { BSC } from '@lh/chain';
import { writeFileSync } from 'node:fs';
import { createPublicClient, http, toHex, type Hex } from 'viem';
import { bsc } from 'viem/chains';
import { topic } from '../src/discovery/abis';
import type { RawLog } from '../src/discovery/types';

const OUT = new URL('../src/discovery/__fixtures__/', import.meta.url).pathname;
const client = createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com', { timeout: 30_000 }) });
const head = (await client.getBlockNumber()) - 50n; // load-balanced RPC: stay behind the slowest node

type RpcLog = RawLog & { blockNumber: Hex; transactionHash: Hex; logIndex: Hex };

async function getLogs(address: Hex, topic0: Hex, from: bigint, to: bigint): Promise<RpcLog[]> {
  return client.request({
    method: 'eth_getLogs',
    params: [{ address, topics: [topic0], fromBlock: toHex(from), toBlock: toHex(to) }],
  } as never);
}

/** Walk back from head in `step` windows until `pick` accepts a log. */
async function findBack(address: Hex, topic0: Hex, span: bigint, step: bigint, pick: (l: RpcLog) => Promise<boolean>) {
  for (let to = head; to > head - span; to -= step) {
    const logs = await getLogs(address, topic0, to - step + 1n, to);
    for (const l of logs.reverse()) if (await pick(l)) return l;
  }
  return undefined;
}

async function txLogs(hash: Hex): Promise<RawLog[]> {
  const r = await client.getTransactionReceipt({ hash });
  return r.logs.map((l) => ({
    address: l.address,
    topics: l.topics as Hex[],
    data: l.data,
    blockNumber: toHex(l.blockNumber),
    transactionHash: l.transactionHash,
    logIndex: toHex(l.logIndex),
  }));
}

const lower = (a: string) => a.toLowerCase();
const word = (t: Hex | undefined) => (t ? `0x${t.slice(26)}` : '');
const quotes = new Set([lower(BSC.WBNB), lower(BSC.USDT), '0x0000000000000000000000000000000000000000']);

function save(name: string, source: string, note: string, logs: RawLog[]) {
  writeFileSync(`${OUT}${name}.json`, `${JSON.stringify({ name, source, note, recordedAt: new Date().toISOString(), logs }, null, 2)}\n`);
  console.log(`  saved ${name}.json (${logs.length} logs) ${note}`);
}

// V2: a PairCreated with a WBNB/USDT side whose tx also contains that pair's Mint (addLiquidityETH creating the pair).
const v2 = await findBack(BSC.pancakeV2.factory, topic.v2PairCreated, 20_000n, 2_000n, async (l) => {
  if (![word(l.topics[1]), word(l.topics[2])].some((a) => quotes.has(lower(a)))) return false;
  const pair = lower(`0x${l.data.slice(26, 66)}`);
  const logs = await txLogs(l.transactionHash);
  return logs.some((x) => lower(x.address) === pair && x.topics[0] === topic.v2Mint);
});
if (v2) save('v2-pair-and-mint', 'v2', `tx ${v2.transactionHash}`, await txLogs(v2.transactionHash));
else console.log('  v2: no example found');

// V3: PoolCreated with a quote side; Initialize + Mint on that pool in the same tx.
const v3 = await findBack(BSC.pancakeV3.factory, topic.v3PoolCreated, 40_000n, 4_000n, async (l) => {
  if (![word(l.topics[1]), word(l.topics[2])].some((a) => quotes.has(lower(a)))) return false;
  const pool = lower(`0x${l.data.slice(90, 130)}`);
  const logs = await txLogs(l.transactionHash);
  return logs.some((x) => lower(x.address) === pool && x.topics[0] === topic.v3Mint);
});
if (v3) save('v3-pool-init-mint', 'v3', `tx ${v3.transactionHash}`, await txLogs(v3.transactionHash));
else console.log('  v3: no example found');

// Infinity CL: Initialize with a quote side and a ModifyLiquidity for that pool id in the same tx.
const cl = await findBack(BSC.infinity.clPoolManager, topic.clInitialize, 30_000n, 3_000n, async (l) => {
  if (![word(l.topics[2]), word(l.topics[3])].some((a) => quotes.has(lower(a)))) return false;
  const logs = await txLogs(l.transactionHash);
  return logs.some((x) => x.topics[0] === topic.clModifyLiquidity && x.topics[1] === l.topics[1]);
});
if (cl) save('infinity-cl-init-modify', 'infinity-cl', `tx ${cl.transactionHash}`, await txLogs(cl.transactionHash));
else console.log('  infinity-cl: no example found');

// four.meme TokenCreate (graduations were not observed on-chain; see docs/phase-2.md).
const fm = await findBack(BSC.launchpads.fourMemeTokenManager2, topic.fmTokenCreate, 5_000n, 1_000n, async () => true);
if (fm) save('fourmeme-token-create', 'fourmeme-grad', `tx ${fm.transactionHash}`, await txLogs(fm.transactionHash));
else console.log('  four.meme: no example found');

// Flap: a LaunchedToDEX graduation tx.
const fl = await findBack(BSC.launchpads.flapPortal, topic.flLaunchedToDEX, 100_000n, 5_000n, async () => true);
if (fl) save('flap-launched-to-dex', 'flap-grad', `tx ${fl.transactionHash}`, await txLogs(fl.transactionHash));
else console.log('  flap: no example found');

// Flap TokenCreated (for the relabel path).
const flc = await findBack(BSC.launchpads.flapPortal, topic.flTokenCreated, 5_000n, 1_000n, async () => true);
if (flc) save('flap-token-created', 'flap-grad', `tx ${flc.transactionHash}`, await txLogs(flc.transactionHash));

console.log(`head ${head}`);
