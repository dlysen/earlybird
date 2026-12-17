import { describe, expect, it } from 'vitest';
import { NonceManager } from './nonce';

const chain = (n: { v: number }) => ({ getTransactionCount: async () => n.v });
const A = '0x0000000000000000000000000000000000000001' as const;

describe('NonceManager', () => {
  it('hands out increasing nonces from the chain count', async () => {
    const m = new NonceManager(chain({ v: 5 }), A);
    expect([await m.take(), await m.take(), await m.take()]).toEqual([5, 6, 7]);
  });

  it('releases only the most recent nonce', async () => {
    const m = new NonceManager(chain({ v: 0 }), A);
    const a = await m.take();
    const b = await m.take();
    m.release(a); // not the latest: ignored, else b would be reused
    expect(await m.take()).toBe(2);
    m.release(2);
    expect(await m.take()).toBe(2);
    expect(b).toBe(1);
  });

  it('sync never goes backwards, resync follows the chain', async () => {
    const c = { v: 3 };
    const m = new NonceManager(chain(c), A);
    await m.take(); // 3
    await m.take(); // 4
    c.v = 4; // node hasn't seen our last tx yet
    await m.sync();
    expect(m.peek).toBe(5);
    c.v = 9; // txs sent elsewhere / after a restart
    await m.resync();
    expect(await m.take()).toBe(9);
  });
});
