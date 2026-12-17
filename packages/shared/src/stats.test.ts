import { describe, expect, it } from 'vitest';
import { RollingStats } from './stats';

describe('RollingStats', () => {
  it('computes nearest-rank percentiles', () => {
    const s = new RollingStats(100);
    for (let i = 1; i <= 100; i++) s.push(i);
    expect(s.percentile(50)).toBe(50);
    expect(s.percentile(95)).toBe(95);
    expect(s.percentile(100)).toBe(100);
  });

  it('keeps only the last `capacity` values', () => {
    const s = new RollingStats(3);
    [1, 2, 3, 10, 20, 30].forEach((v) => s.push(v));
    expect(s.count).toBe(3);
    expect(s.percentile(0)).toBe(10);
    expect(s.percentile(100)).toBe(30);
  });

  it('is NaN when empty', () => {
    expect(new RollingStats(4).percentile(50)).toBeNaN();
  });
});
