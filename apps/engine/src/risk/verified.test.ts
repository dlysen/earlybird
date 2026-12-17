import { describe, expect, it, vi } from 'vitest';
import { VerificationCheck } from './verified';

const T = '0x5542b0aec625fca0bd1023e724bb0be7031353c7' as const;
const answer = (body: unknown) => vi.fn(async () => ({ json: async () => body }) as Response);

describe('VerificationCheck', () => {
  it('reads verified / unverified from the API', async () => {
    expect(await new VerificationCheck('k', 56, { fetch: answer({ status: '1', result: [{ SourceCode: 'contract X {}' }] }) }).check(T)).toBe('verified');
    expect(await new VerificationCheck('k', 56, { fetch: answer({ status: '1', result: [{ SourceCode: '' }] }) }).check(T)).toBe('unverified');
  });

  it('never blocks on errors, rate limits or a missing key', async () => {
    expect(await new VerificationCheck('k', 56, { fetch: answer({ status: '0', result: 'Max rate limit reached' }) }).check(T)).toBe('unknown');
    expect(await new VerificationCheck('k', 56, { fetch: vi.fn(async () => { throw new Error('timeout'); }) }).check(T)).toBe('unknown');
    const f = answer({});
    const off = new VerificationCheck(undefined, 56, { fetch: f });
    expect(off.enabled).toBe(false);
    expect(await off.check(T)).toBe('unknown');
    expect(f).not.toHaveBeenCalled();
  });

  it('caches verified for good, re-asks unverified after recheckMs, shares one request', async () => {
    const f = answer({ status: '1', result: [{ SourceCode: '' }] });
    const v = new VerificationCheck('k', 56, { fetch: f, recheckMs: 60_000 });
    await Promise.all([v.check(T, 0), v.check(T, 0)]);
    expect(f).toHaveBeenCalledTimes(1);
    await v.check(T, 30_000);
    expect(f).toHaveBeenCalledTimes(1);
    await v.check(T, 61_000);
    expect(f).toHaveBeenCalledTimes(2);

    const g = answer({ status: '1', result: [{ SourceCode: 'x' }] });
    const w = new VerificationCheck('k', 56, { fetch: g });
    await w.check(T, 0);
    await w.check(T, 10_000_000);
    expect(g).toHaveBeenCalledTimes(1);
  });
});
