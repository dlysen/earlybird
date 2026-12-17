import { describe, expect, it } from 'vitest';
import { classifyLp, cleanText, codeFingerprint, drainOf, hasMintSelector, priceFromReserves, priceFromSqrt } from './launchChecks';

const E = 10n ** 18n;

describe('launch checks', () => {
  it('classifies LP holdings', () => {
    const base = { supply: 100n * E, maxSupply: 100n * E, burned: 0n, locked: 0n, dev: 0n };
    expect(classifyLp({ ...base, burned: 100n * E }).status).toBe('burned');
    expect(classifyLp({ ...base, locked: 97n * E }).status).toBe('locked');
    expect(classifyLp({ ...base, dev: 100n * E })).toMatchObject({ status: 'dev-held', devBps: 10_000 });
    expect(classifyLp({ ...base, locked: 60n * E, dev: 40n * E }).status).toBe('partly-locked');
    expect(classifyLp({ ...base }).status).toBe('moved');
    // supply collapsed to under 10% of its peak: the dev pulled the liquidity (e.g. 0x1888…1b89)
    expect(classifyLp({ ...base, supply: 1n * E }).status).toBe('removed');
  });

  it('prices from reserves and sqrtPrice in both token orders', () => {
    // 10 BNB vs 1,000,000 tokens => 1e-5 BNB per token
    expect(priceFromReserves(1_000_000n * E, 10n * E, 18)).toBeCloseTo(1e-5, 12);
    expect(priceFromReserves(1_000_000n * 10n ** 9n, 10n * E, 9)).toBeCloseTo(1e-5, 12);
    const sqrt = (ratio: number) => BigInt(Math.round(Math.sqrt(ratio) * 2 ** 96));
    // token is currency0: price1per0 = quote per token
    expect(priceFromSqrt(sqrt(1e-5), true, 18)).toBeCloseTo(1e-5, 10);
    // token is currency1: price1per0 = token per quote = 1e5
    expect(priceFromSqrt(sqrt(1e5), false, 18)).toBeCloseTo(1e-5, 10);
  });

  it('finds mint selectors only as PUSH4 operands', () => {
    expect(hasMintSelector('0x6080604052346340c10f1914')).toBe(true);
    expect(hasMintSelector('0x608060405234a9059cbb')).toBe(false);
    expect(hasMintSelector('0x')).toBe(false);
  });

  it('cleans token-supplied names', () => {
    expect(cleanText('  Moon\u0000 \u202eCoin\n ', 64)).toBe('Moon Coin');
    expect(cleanText('🚀'.repeat(40), 32)).toBe('🚀'.repeat(32));
    expect(cleanText('', 10)).toBeNull();
    expect(cleanText(42, 10)).toBeNull();
  });

  it('flags a drained pool and forged supply even when the LP stays locked', () => {
    const E = 10n ** 18n;
    // 15.9 BNB at peak, 0.00017 now
    expect(drainOf({ quoteReserve: 172439943404138n, baseline: 159n * E / 10n, tokenReserve: 1n, tokenSupply: 10n * E })).toEqual({ drained: true, forged: false });
    // pool holds 87,000x the total supply
    expect(drainOf({ quoteReserve: 15n * E, baseline: 15n * E, tokenReserve: 87271488083428058101210n, tokenSupply: E })).toEqual({ drained: true, forged: true });
    // normal: price down 50%, pool intact
    expect(drainOf({ quoteReserve: 11n * E, baseline: 15n * E, tokenReserve: E / 2n, tokenSupply: E })).toEqual({ drained: false, forged: false });
  });

  it('fingerprints code without the metadata trailer', () => {
    // metadata blob: CBOR map (0xa2…) followed by its 2-byte length
    const blob = (fill: string) => { const b = `a2${fill}`; return b + (b.length / 2).toString(16).padStart(4, '0'); };
    const body = '6080604052348015600f57600080fd5b50';
    const a = codeFingerprint(`0x${body}${blob('11'.repeat(10))}`);
    const b = codeFingerprint(`0x${body}${blob('22'.repeat(10))}`);
    expect(a).toBe(b);
    expect(a).not.toBe(codeFingerprint(`0x${body}00${blob('11'.repeat(10))}`));
    expect(codeFingerprint('0x')).toBeNull();
  });
});
