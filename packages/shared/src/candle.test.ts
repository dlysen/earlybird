import { describe, expect, it } from 'vitest';
import { candle4h, candleText, H4, parseOhlcv, windowStart } from './candle';
import { trend4h } from './candle';

const T0 = Date.UTC(2026, 11, 8, 0, 0); // 00:00 UTC window
const json = (rows: unknown[]) => ({ data: { attributes: { ohlcv_list: rows } } });
// GeckoTerminal shape: [unix s, o, h, l, c, v], newest first; the 00:00 one is still forming at 01:31
const LIST = json([
  [T0 / 1000, 1.949e-10, 2.39e-10, 1.92e-10, 2.063e-10, 3082],
  [(T0 - H4) / 1000, 1.96e-10, 1.98e-10, 1.94e-10, 1.949e-10, 349],
  [(T0 - 2 * H4) / 1000, 'x', 1, 1, 1, 1],
]);
const NOW = T0 + 91 * 60_000;

describe('4h candle buy timing', () => {
  it('parses GeckoTerminal OHLCV, dropping bad rows', () => {
    const l = parseOhlcv(LIST);
    expect(l).toHaveLength(2);
    expect(l[0]!.t).toBe(T0);
    expect(parseOhlcv({ data: null })).toEqual([]);
  });

  it('windows are UTC-aligned 4h', () => {
    expect(windowStart(NOW)).toBe(T0);
    expect(windowStart(T0 + H4 - 1)).toBe(T0);
  });

  it('closed = the last finished candle; current = the forming one', () => {
    const l = parseOhlcv(LIST);
    const closed = candle4h(l, NOW, 'closed');
    expect(closed).toMatchObject({ openAt: T0 - H4, bullish: false });
    expect(candleText(closed)).toBe('red -0.6% (20:00–00:00 UTC, closed)');
    const cur = candle4h(l, NOW, 'current');
    expect(cur).toMatchObject({ openAt: T0, bullish: true });
    expect(candleText(cur)).toMatch(/^green \+5\.8% \(00:00–04:00 UTC, forming\)$/);
  });

  it('no candle for the window (no trades) is not bullish', () => {
    const k = candle4h(parseOhlcv(LIST), T0 + 2 * H4 + 60_000, 'closed');
    expect(k).toMatchObject({ bullish: false, pct: null });
    expect(candleText(k)).toMatch(/^no trades in the last closed 4h candle/);
  });

  it('flat candle (close = open) is not bullish', () => {
    expect(candle4h([{ t: T0 - H4, o: 1, h: 1, l: 1, c: 1, v: 1 }], NOW, 'closed').bullish).toBe(false);
  });

  it('trend: the last 6 windows oldest first, forming flagged, gaps left out', () => {
    const t = trend4h(parseOhlcv(LIST), NOW);
    expect(t.map((k) => [k.openAt, k.bullish, k.forming])).toEqual([[T0 - H4, false, false], [T0, true, true]]);
  });
});
