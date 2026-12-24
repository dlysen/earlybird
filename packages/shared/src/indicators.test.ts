import { describe, expect, it } from 'vitest';
import { ema, macd, regimeOf, rsi } from './indicators';

describe('indicators', () => {
  it('ema: seeded with the simple average, then smoothed', () => {
    const e = ema([1, 2, 3, 4, 5], 3);
    expect(e.slice(0, 2)).toEqual([null, null]);
    expect(e[2]).toBe(2);
    expect(e[3]).toBe(3); // 4*0.5 + 2*0.5
    expect(e[4]).toBe(4);
  });

  it('rsi: 100 on only gains, 0 on only losses, ~50 when balanced', () => {
    const up = Array.from({ length: 30 }, (_, i) => 100 + i);
    expect(rsi(up).at(-1)).toBe(100);
    const down = up.slice().reverse();
    expect(rsi(down).at(-1)).toBe(0);
    const zig = Array.from({ length: 40 }, (_, i) => (i % 2 ? 101 : 100));
    expect(rsi(zig).at(-1)!).toBeGreaterThan(40);
    expect(rsi(zig).at(-1)!).toBeLessThan(60);
  });

  it('macd: positive line in a steady rise, histogram defined once the signal is', () => {
    const up = Array.from({ length: 60 }, (_, i) => 100 * 1.01 ** i);
    const m = macd(up);
    expect(m.line[24]).toBeNull();
    expect(m.line.at(-1)!).toBeGreaterThan(0);
    expect(m.signal.at(-1)).not.toBeNull();
    expect(m.hist.at(-1)).not.toBeNull();
  });

  it('regime: uptrend, downtrend, range, or null without enough days', () => {
    const rise = Array.from({ length: 260 }, (_, i) => 100 * 1.005 ** i);
    expect(regimeOf(rise)!.regime).toBe('uptrend');
    expect(regimeOf(rise.slice().reverse())!.regime).toBe('downtrend');
    const flat = Array.from({ length: 260 }, (_, i) => (i < 200 ? 100 * 1.003 ** i : 100 * 1.003 ** 200 * 0.997 ** (i - 200))); // rose, now falling under a rising EMA200
    expect(regimeOf(flat)!.regime).toBe('range');
    expect(regimeOf(rise.slice(0, 100))).toBeNull();
  });
});
