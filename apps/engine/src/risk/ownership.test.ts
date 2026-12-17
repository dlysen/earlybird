import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkOwnership, decodeOwner, OwnershipWatcher, type CallClient, type OwnershipUpdate } from './ownership';

const TOKEN = '0x1111111111111111111111111111111111111111' as const;
const word = (addr: string) => `0x${'0'.repeat(24)}${addr.slice(2)}` as `0x${string}`;
const DEV = '0x2222222222222222222222222222222222222222';

/** Fake client: answers per selector, or throws. */
function client(map: Record<string, `0x${string}` | Error>): CallClient & { calls: number } {
  const c = {
    calls: 0,
    async call({ data }: { data: `0x${string}` }) {
      c.calls++;
      const v = map[data];
      if (v instanceof Error) throw v;
      return { data: v };
    },
  };
  return c;
}
const revert = () => Object.assign(new Error('execution reverted'), { name: 'CallExecutionError' });

describe('ownership', () => {
  afterEach(() => vi.useRealTimers());

  it('decodes only clean address words', () => {
    expect(decodeOwner(word(DEV))).toBe(DEV);
    expect(decodeOwner('0x')).toBeUndefined();
    expect(decodeOwner(`0x${'f'.repeat(64)}`)).toBeUndefined();
  });

  it('classifies renounced, dead, owned, getOwner fallback, none and unknown', async () => {
    expect((await checkOwnership(client({ '0x8da5cb5b': word('0x0000000000000000000000000000000000000000') }), TOKEN)).status).toBe('renounced');
    expect((await checkOwnership(client({ '0x8da5cb5b': word('0x000000000000000000000000000000000000dEaD') }), TOKEN)).status).toBe('renounced');
    const owned = await checkOwnership(client({ '0x8da5cb5b': word(DEV) }), TOKEN);
    expect(owned).toMatchObject({ status: 'owned', owner: DEV, method: 'owner()' });
    const bep20 = await checkOwnership(client({ '0x8da5cb5b': revert(), '0x893d20e8': word(DEV) }), TOKEN);
    expect(bep20).toMatchObject({ status: 'owned', method: 'getOwner()' });
    expect((await checkOwnership(client({ '0x8da5cb5b': revert(), '0x893d20e8': '0x' }), TOKEN)).status).toBe('none');
    expect((await checkOwnership(client({ '0x8da5cb5b': new Error('timeout'), '0x893d20e8': new Error('timeout') }), TOKEN)).status).toBe('unknown');
  });

  it('re-checks an owned token until it is renounced, reporting the change', async () => {
    vi.useFakeTimers();
    const answers: `0x${string}`[] = [word(DEV), word(DEV), word('0x0000000000000000000000000000000000000000')];
    const c: CallClient & { calls: number } = {
      calls: 0,
      async call() {
        return { data: answers[Math.min(c.calls++, answers.length - 1)] };
      },
    };
    const updates: OwnershipUpdate[] = [];
    const w = new OwnershipWatcher(c, 56, (u) => updates.push(u), [0, 1_000, 2_000, 3_000]);
    w.track(TOKEN);
    w.track(TOKEN); // dedup
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(c.calls).toBe(3); // stopped after renounce
    expect(updates.map((u) => [u.ownership.status, u.changed])).toEqual([
      ['owned', true],
      ['owned', false],
      ['renounced', true],
    ]);
    expect(w.watching).toBe(0);
  });

  it('keeps a known answer when a later check hits an RPC error', async () => {
    vi.useFakeTimers();
    let n = 0;
    const c: CallClient = {
      async call() {
        if (n++ === 0) return { data: word(DEV) };
        throw new Error('socket hang up');
      },
    };
    const updates: OwnershipUpdate[] = [];
    const w = new OwnershipWatcher(c, 56, (u) => updates.push(u), [0, 1_000]);
    w.track(TOKEN);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.ownership.status).toBe('owned');
  });
});
