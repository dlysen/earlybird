import { describe, expect, it, vi } from 'vitest';
import { traceOrigin } from './origin';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const TOKEN = A(0xaa), CREATOR = A(0xc1), LAUNCHER = A(0x1a), ADDER = A(0xad), FUNDER = A(0xf0);

function client(fundedAt: bigint) {
  return {
    getTransaction: vi.fn(async ({ hash }: { hash: string }) =>
      hash === '0x01' ? { from: ADDER, to: A(0x10ed), blockNumber: 10_000n } : { from: CREATOR, to: LAUNCHER, blockNumber: 9_996n }),
    getBlockNumber: vi.fn(async () => 12_000n),
    request: vi.fn(async () => [{ transactionHash: '0x02', blockNumber: '0x270c' }]), // block 9996
    getBalance: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => (blockNumber >= fundedAt ? 10n ** 18n : 0n)),
    getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({
      transactions: blockNumber === fundedAt ? [{ from: A(0x99), to: A(0x98) }, { from: FUNDER, to: CREATOR }] : [],
    })),
  };
}

describe('traceOrigin', () => {
  it('finds LP adder, creator, launcher and the funder block by balance search', async () => {
    const o = await traceOrigin(client(9_990n) as never, { token: TOKEN, txHash: '0x01' });
    expect(o).toMatchObject({ lpAdder: ADDER, creator: CREATOR, launcher: LAUNCHER, createBlock: 9_996n, funder: FUNDER });
  });

  it('a wallet already funded at the window start has no funder (funded earlier)', async () => {
    const o = await traceOrigin(client(0n) as never, { token: TOKEN, txHash: '0x01' });
    expect(o.funder).toBeNull();
    expect(o.funderNote).toBe('funded-earlier');
  });

  it('never throws when every call fails', async () => {
    const bad = { getTransaction: vi.fn(async () => { throw new Error('x'); }), getBlockNumber: vi.fn(async () => { throw new Error('x'); }), request: vi.fn(), getBalance: vi.fn(), getBlock: vi.fn() };
    await expect(traceOrigin(bad as never, { token: TOKEN, txHash: '0x01' })).resolves.toMatchObject({ creator: null, funder: null });
  });
});
