import { describe, expect, it } from 'vitest';
import { aggregate, type EventRow } from './history';

const ex = '0xc7f4a8ad6a56e5a3c6549bcd65e55c17c780fd19';
const ev = (event: string, lotId: bigint, args: Record<string, string>, block = 10n, token: string | null = null): EventRow => ({ executor: ex, event, lotId, token, txHash: `0x${String(lotId).padStart(64, '0')}`, block, args });

describe('aggregate', () => {
  it('sums USDT in and out per lot, marks deferred and abandoned, adds the token', () => {
    const lots = aggregate(
      [
        ev('Joined', 1n, { usdtIn: '200' }, 10n),
        ev('Paid', 1n, { usdt: '150' }),
        ev('PayoutDeferred', 1n, { usdt: '20' }),
        ev('Joined', 2n, { usdtIn: '100' }, 20n),
        ev('Abandoned', 2n, { shares: '5' }),
      ],
      [ev('Bought', 1n, {}, 10n, '0xaaaa000000000000000000000000000000000001')],
    );
    expect(lots.map((l) => l.lotId)).toEqual(['2', '1']); // newest first
    expect(lots[1]).toMatchObject({ usdtIn: '200', usdtOut: '170', deferred: '20', abandoned: false, token: '0xaaaa000000000000000000000000000000000001' });
    expect(lots[0]).toMatchObject({ usdtIn: '100', usdtOut: '0', abandoned: true, token: null });
  });

  it('ignores payouts for lots the user never joined', () => {
    expect(aggregate([ev('Paid', 9n, { usdt: '5' })], [])).toEqual([]);
  });

  it('keeps the same lot id on two executors apart', () => {
    const other = { ...ev('Joined', 1n, { usdtIn: '7' }), executor: '0x1111111111111111111111111111111111111111' };
    expect(aggregate([ev('Joined', 1n, { usdtIn: '3' }), other], [])).toHaveLength(2);
  });
});
