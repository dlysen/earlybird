import { describe, expect, it } from 'vitest';
import { baitWallets, flowReasons, PoolFlow } from './poolFlow';

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const TOKEN = '0xffffffffffffffffffffffffffffffffffffffff'; // > WBNB: WBNB is token0
const EX = '0x00000000000000000000000000000000000000ee';
const E18 = 10n ** 18n;
type S = { block: number; from: string; buyBnb?: number; sellBnb?: number; to?: string };

function client(swaps: S[], burnBlock?: number) {
  const tx = new Map(swaps.map((s, i) => [`0x${String(i).padStart(64, '0')}`, s.from]));
  return {
    readContract: async () => WBNB,
    getTransaction: async ({ hash }: { hash: string }) => ({ from: tx.get(hash)! }),
    getLogs: async ({ event, toBlock }: { event: { name: string }; toBlock?: bigint }) =>
      event.name === 'Burn'
        ? burnBlock === undefined ? [] : [{ blockNumber: BigInt(burnBlock), args: {} }]
        : swaps
            .map((s, i) => ({
              blockNumber: BigInt(s.block),
              transactionHash: `0x${String(i).padStart(64, '0')}`,
              args: {
                sender: '0x10ed43c718714eb63d5aa57b78b54704e256024e',
                to: s.to ?? s.from,
                amount0In: BigInt(Math.round((s.buyBnb ?? 0) * 1e6)) * (E18 / 1_000_000n),
                amount1In: s.sellBnb ? 1000n : 0n,
                amount0Out: BigInt(Math.round((s.sellBnb ?? 0) * 1e6)) * (E18 / 1_000_000n),
                amount1Out: s.buyBnb ? 1000n : 0n,
              },
            }))
            .filter((l) => toBlock === undefined || l.blockNumber <= toBlock),
  };
}
const opts = (o: Partial<{ isFlagged: (w: string) => boolean; enough: number }> = {}) => ({
  wbnb: WBNB as `0x${string}`, executor: EX as `0x${string}`, isFlagged: () => false, minBuyBnb: 0.005, enough: 3, ...o,
});
void TOKEN;

describe('pool flow', () => {
  it('counts distinct real buyers, not dust, not the deployer, not us', async () => {
    const f = await new PoolFlow(client([
      { block: 2, from: '0xseed', buyBnb: 0.0001 },
      { block: 9, from: '0xus', buyBnb: 0.0002, to: EX },
      { block: 30, from: '0xa', buyBnb: 0.1 },
      { block: 31, from: '0xa', buyBnb: 0.1 },
      { block: 32, from: '0xdev', buyBnb: 1 },
      { block: 33, from: '0xb', sellBnb: 0.2 },
    ]) as never).read('0x5555555555555555555555555555555555555555', 1n, { ...opts(), exclude: ['0xdev'] });
    expect(f.seededBy).toBe('0xseed');
    expect(f.independent).toEqual(['0xa']);
    expect(flowReasons(f, { isFlagged: () => false, minBuyers: 3 })).toEqual(['few-buyers']);
    expect(flowReasons(f, { isFlagged: (w) => w === '0xseed', minBuyers: 1 })).toEqual(['bait-seeded']);
  });

  it('stops looking once enough buyers are found', async () => {
    const pf = new PoolFlow(client(Array.from({ length: 30 }, (_, i) => ({ block: i + 1, from: `0x${i}`, buyBnb: 0.05 }))) as never);
    const f = await pf.read('0x5555555555555555555555555555555555555555', 1n, opts());
    expect(f.independent).toHaveLength(3);
    expect(pf.lookups).toBe(3);
  });

  it('bait: LP pulled soon after our buy with only dust swappers → their wallets; a real buyer → not bait', async () => {
    const pf = new PoolFlow(client([{ block: 2, from: '0xseed', buyBnb: 0.0001 }, { block: 9, from: '0xus', buyBnb: 0.0002, to: EX }], 44) as never);
    const f = await pf.read('0x5555555555555555555555555555555555555555', 1n, opts({ enough: 1e9 }));
    expect(baitWallets(f, 9n, 60, 0.005)).toEqual(['0xseed']);
    expect(baitWallets(f, 9n, 20, 0.005)).toBeNull(); // pulled too long after
    const g = await new PoolFlow(client([{ block: 2, from: '0xseed', buyBnb: 0.0001 }, { block: 5, from: '0xreal', buyBnb: 0.3 }, { block: 9, from: '0xus', buyBnb: 0.0002, to: EX }], 44) as never)
      .read('0x5555555555555555555555555555555555555555', 1n, opts({ enough: 1e9 }));
    expect(baitWallets(g, 9n, 60, 0.005)).toBeNull();
  });
});
