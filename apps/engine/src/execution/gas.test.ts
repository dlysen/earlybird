import { describe, expect, it } from 'vitest';
import { buyGasLimit, GAS_CAP, gasFromUsed } from './live';

describe('LIVE gas limits (multi-user buyFor)', () => {
  it('buy: round-trip sim (+30%, overhead) + USDT hop + per-user cost, floor and cap kept', () => {
    // 灵羊 (2026-12-08): router buy 237k + sell 365k -> 863,022 for the swap part
    expect(buyGasLimit(450_000n, { buy: 237_191, sell: 365_134 }, 3, 110_000n)).toBe(863_022n + 140_000n + 330_000n);
    expect(buyGasLimit(450_000n, { buy: 100_000, sell: 100_000 }, 1, 110_000n)).toBe(450_000n + 140_000n + 110_000n); // light token: the floor
    expect(buyGasLimit(450_000n, undefined, 20, 110_000n)).toBe(450_000n + 140_000n + 2_200_000n);
    expect(buyGasLimit(450_000n, { buy: 900_000, sell: 900_000 }, 100, 110_000n)).toBe(GAS_CAP);
  });

  it('measured 40-user buyFor (3.31M on the fork) fits under the limit we send', () => {
    expect(buyGasLimit(450_000n, { buy: 120_000, sell: 120_000 }, 40, 110_000n)).toBeGreaterThan(3_310_943n);
  });

  it('from a simulated / estimated gas: +30% + margin, floor and cap kept', () => {
    expect(gasFromUsed(450_000n, 556_985n)).toBe(774_080n);
    expect(gasFromUsed(300_000n, 100_000n)).toBe(300_000n);
    expect(gasFromUsed(300_000n, 9_000_000n)).toBe(GAS_CAP);
  });
});
