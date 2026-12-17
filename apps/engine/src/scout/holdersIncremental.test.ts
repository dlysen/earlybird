import type { Address } from '@lh/shared';
import { describe, expect, it } from 'vitest';
import { applyTransfers, HolderIndex, holderStats } from './holdersIncremental';

const TOKEN = ('0x' + 't'.replace('t', 'a').repeat(40)) as Address;
const POOL = '0x' + 'b'.repeat(40);
const ZERO = '0x' + '0'.repeat(40);
const w = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const topic = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const E18 = 10n ** 18n;

/** Deterministic transfer history: mint to the deployer, pool seeded, then random-ish moves. */
function history(n: number) {
  const logs: { block: number; from: string; to: string; value: bigint }[] = [];
  logs.push({ block: 1000, from: ZERO, to: w(1), value: 1_000_000n * E18 });
  logs.push({ block: 1001, from: w(1), to: POOL, value: 500_000n * E18 });
  let seed = 7;
  const rnd = (m: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % m);
  for (let i = 0; i < n; i++) {
    const to = w(2 + rnd(40));
    logs.push({ block: 1002 + i * 37, from: POOL, to, value: BigInt(1 + rnd(1000)) * E18 });
    if (i % 3 === 0) logs.push({ block: 1002 + i * 37, from: to, to: POOL, value: 1n * E18 });
  }
  return logs;
}

function fakeClient(logs: ReturnType<typeof history>) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    request: async ({ params }: { params: [{ fromBlock: string; toBlock: string }] }) => {
      calls++;
      const from = Number(BigInt(params[0].fromBlock));
      const to = Number(BigInt(params[0].toBlock));
      return logs
        .filter((l) => l.block >= from && l.block <= to)
        .map((l) => ({ blockNumber: `0x${l.block.toString(16)}`, topics: ['0xddf2', topic(l.from), topic(l.to)], data: '0x' + l.value.toString(16).padStart(64, '0') }));
    },
  };
}

describe('HolderIndex', () => {
  it('incremental runs match a full recompute and only fetch new blocks', async () => {
    const logs = history(300);
    const head = BigInt(logs[logs.length - 1]!.block + 10);
    const kv = new Map<string, string>();
    const store = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => kv.set(k, v) };
    const client = fakeClient(logs);
    const idx = new HolderIndex(client as never, store, { chunk: 1000, maxChunksPerRun: 3 });
    const args = { token: TOKEN, pool: POOL, startBlock: 900n, supply: 1_000_000n * E18, insiders: [w(1)] };

    // three runs of 3 chunks each, then caught up
    let r = await idx.update({ ...args, head });
    expect(r?.complete).toBe(false);
    while (!r?.complete) r = await idx.update({ ...args, head });
    const callsAtHead = client.calls;

    const full = new Map<string, bigint>();
    applyTransfers(full, logs);
    expect(r).toMatchObject({ ...holderStats(full, { token: TOKEN, pool: POOL, supply: 1_000_000n * E18, insiders: [w(1)] }), partial: false });
    expect(r.insiderBps).toBe(5000);

    // nothing new: one cheap call; a moved head fetches just the gap
    await idx.update({ ...args, head });
    expect(client.calls).toBe(callsAtHead);
    await idx.update({ ...args, head: head + 500n });
    expect(client.calls).toBe(callsAtHead + 1);
  });

  it('keeps a saved index when the estimated start drifts a little earlier (no reset loop)', async () => {
    const logs = history(50);
    const head = BigInt(logs[logs.length - 1]!.block + 10);
    const kv = new Map<string, string>();
    const client = fakeClient(logs);
    const idx = new HolderIndex(client as never, { get: async (k) => kv.get(k) ?? null, set: async (k, v) => kv.set(k, v) });
    const args = { token: TOKEN, pool: POOL, supply: 1_000_000n * E18, head };
    const r1 = await idx.update({ ...args, startBlock: 900n, startTolerance: 1_000n });
    const calls = client.calls;
    // the next check estimates a start 12 blocks earlier: within tolerance, nothing is re-fetched
    const r2 = await idx.update({ ...args, startBlock: 888n, startTolerance: 1_000n });
    expect(client.calls).toBe(calls);
    expect(r2?.holders).toBe(r1?.holders);
    // without tolerance the old behaviour re-indexes from scratch
    await idx.update({ ...args, startBlock: 880n });
    expect(client.calls).toBeGreaterThan(calls);
  });

  it('flags a partial book when the mint is before the window', async () => {
    const logs = history(20);
    const kv = new Map<string, string>();
    const idx = new HolderIndex(fakeClient(logs) as never, { get: async (k) => kv.get(k) ?? null, set: async (k, v) => kv.set(k, v) });
    const r = await idx.update({ token: TOKEN, pool: POOL, startBlock: 1001n, head: 2000n, supply: 1_000_000n * E18 });
    expect(r?.partial).toBe(true);
  });

  it('excludes the pool, burn address and the token itself', () => {
    const b = new Map<string, bigint>([
      [POOL, 10n],
      ['0x000000000000000000000000000000000000dead', 10n],
      [TOKEN, 10n],
      [w(5), 10n],
    ]);
    expect(holderStats(b, { token: TOKEN, pool: POOL, supply: 100n })).toEqual({ holders: 1, top10Bps: 1000, insiderBps: 0 });
  });
});
