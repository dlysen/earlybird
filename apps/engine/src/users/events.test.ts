import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, type Address } from 'viem';
import { EB_EXECUTOR_ABI } from '@lh/chain/abi/earlyBird';
import { EventIndexer, toRow, type EbEventRow } from './events';

const EX = '0xc7f4a8AD6A56E5A3C6549bCD65E55c17C780Fd19' as Address;
const USER = '0x7D70faa7598b12EbF8ded77B44787cF22dE3B029' as Address;

/** A real-looking Joined log at `block`. */
function joined(block: bigint, logIndex = 0) {
  const topics = encodeEventTopics({ abi: EB_EXECUTOR_ABI, eventName: 'Joined', args: { lotId: 7n, user: USER } });
  return {
    address: EX.toLowerCase(), topics, data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [199_000_000_000_000_000n, 5n]),
    blockNumber: block, logIndex, transactionHash: `0x${'ab'.repeat(32)}`, blockHash: `0x${'cd'.repeat(32)}`, transactionIndex: 0, removed: false,
  };
}

function setup(head: bigint, logs: ReturnType<typeof joined>[], saved: bigint | null, opts: { failWrite?: boolean } = {}) {
  const calls: { from: bigint; to: bigint }[] = [];
  const written: EbEventRow[] = [];
  const positions: bigint[] = [];
  const client = {
    getBlockNumber: async () => head,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      calls.push({ from: fromBlock, to: toBlock });
      return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
  } as never;
  const ix = new EventIndexer({
    client, chainId: 56, executor: EX, deployBlock: 100n, chunk: 50n, log: () => {},
    store: {
      loadPosition: async () => saved,
      savePosition: async (b) => void positions.push(b),
      write: async (rows) => {
        if (opts.failWrite) throw new Error('db down');
        written.push(...rows);
      },
    },
  });
  return { ix, calls, written, positions };
}

describe('EventIndexer', () => {
  it('decodes a Joined log into a row with lower-case user and string amounts', () => {
    const { ix, written } = setup(200n, [joined(150n, 3)], null);
    return ix.tick().then(() => {
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ chainId: 56, block: 150n, logIndex: 3, event: 'Joined', user: USER.toLowerCase(), lotId: 7n, executor: EX.toLowerCase() });
      expect(written[0]!.args.usdtIn).toBe('199000000000000000');
    });
  });

  it('resumes after the saved block, not from the deploy block', async () => {
    const { ix, calls } = setup(1000n, [], 900n);
    await ix.tick();
    expect(calls[0]!.from).toBe(901n);
    expect(ix.indexedTo).toBe(1000n);
  });

  it('starts at the deploy block when nothing is saved and walks in chunks', async () => {
    const { ix, calls } = setup(220n, [], null);
    await ix.tick();
    expect(calls.map((c) => [c.from, c.to])).toEqual([[100n, 149n], [150n, 199n], [200n, 220n]]);
  });

  it('a failed write keeps the position before that range (nothing is skipped)', async () => {
    const { ix, positions } = setup(200n, [joined(160n)], null, { failWrite: true });
    await ix.tick();
    expect(ix.lastError).toBe('db down');
    expect(positions.every((p) => p < 150n)).toBe(true);
    expect(ix.indexedTo).toBe(149n);
  });

  it('toRow skips pending logs', () => {
    expect(toRow(56, EX, { eventName: 'Joined', args: {}, blockNumber: null, logIndex: null, transactionHash: null })).toBeNull();
  });

  it('after a multi-chunk catch-up the saved position is the head', async () => {
    const { ix, positions } = setup(220n, [], null);
    await ix.tick();
    expect(positions.at(-1)).toBe(220n);
  });
});
