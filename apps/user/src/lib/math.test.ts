import { describe, expect, it } from 'vitest';
import { fmt, maxTradesFor, pct, skipText, tradeSize, tradesFor, validConfig, withSlippage, worstDay } from './math';

const E = 10n ** 18n;

describe('user page math (mirrors EarlyBirdExecutor)', () => {
  it('caps trades a day by the 30 % daily risk', () => {
    expect(maxTradesFor(100)).toBe(30);
    expect(maxTradesFor(200)).toBe(15);
    expect(maxTradesFor(1000)).toBe(3);
    expect(maxTradesFor(10)).toBe(50); // also capped by 50
    expect(maxTradesFor(0)).toBe(0);
  });

  it('validates a config the contract accepts', () => {
    expect(validConfig(100, 30)).toBeNull();
    expect(validConfig(1000, 3)).toBeNull();
    expect(validConfig(1000, 4)).toMatch(/most is 3/);
    expect(validConfig(9, 1)).toMatch(/0.1/);
    expect(validConfig(1001, 1)).toMatch(/10/);
    expect(validConfig(100, 0)).toMatch(/at least 1/);
  });

  it('trade size: 100 USDT at 1 % uses 1 USDT, never below the floor', () => {
    expect(tradeSize(100n * E, 100, 10n * E)).toBe(1n * E);
    expect(tradeSize(10n * E, 100, 10n * E)).toBe(0n);
    expect(tradeSize(11n * E, 1000, 10n * E)).toBe(1n * E); // 1.1 by risk, 1 of room
  });

  it('worst day compounds on what is left', () => {
    const w = worstDay(100n * E, 1000, 3, 10n * E);
    expect(w).toBe(100n * E - (100n * E * 729n) / 1000n); // 0.9^3 left
  });

  it('trades for a BNB amount', () => {
    expect(tradesFor(10n ** 16n, 5n * 10n ** 13n)).toBe(200n);
    expect(tradesFor(10n ** 16n, 0n)).toBe(0n);
  });

  it('formats', () => {
    expect(fmt(1234567n * 10n ** 15n)).toBe('1,234.567');
    expect(fmt(E, 18, 2)).toBe('1');
    expect(fmt(undefined)).toBe('—');
    expect(pct(100)).toBe('1 %');
    expect(pct(250)).toBe('2.5 %');
    expect(pct(15)).toBe('0.15 %');
    expect(skipText(2)).toMatch(/gas/);
    expect(skipText(99)).toMatch(/99/);
  });

  it('slippage floor is never 0 for a live quote', () => {
    expect(withSlippage(1000n, 300)).toBe(970n);
    expect(withSlippage(1n, 300)).toBe(1n);
    expect(withSlippage(0n, 300)).toBe(0n);
  });
});
