import { describe, expect, it } from 'vitest';
import { commandOf, launchesText, matchPosition, parseSell, parseChatIds, positionsText, statusText, zoned } from './format';
import { Telegram } from './telegram';

describe('telegram format', () => {
  it('parses commands and the allowlist', () => {
    expect(commandOf('/status')).toBe('status');
    expect(commandOf('/Kill@LaunchHunterBot now')).toBe('kill');
    expect(commandOf('hello /status')).toBeNull();
    expect([...parseChatIds('123, -456 abc')]).toEqual(['123', '-456']);
  });

  it('midnight Manila is 16:00 UTC', () => {
    expect(zoned(Date.UTC(2026, 11, 5, 16, 0), 'Asia/Manila')).toEqual({ day: '2026-12-06', hour: 0 });
  });

  it('formats status and positions', () => {
    expect(statusText(null, true)).toContain('DOWN');
    expect(statusText({ entries: 'paused', pausedFor: ['kill-switch'], startedAt: 0 }, true, 60_000)).toContain('PAUSED (kill-switch)');
    expect(positionsText([])).toBe('No open paper positions.');
  });

  it('never leaks the token', () => {
    const t = new Telegram('123:SECRET');
    expect(t.redact('fetch https://api.telegram.org/bot123:SECRET/getUpdates failed')).not.toContain('SECRET');
  });
});

describe('launchesText', () => {
  it('sums per-source counts from the heartbeat', () => {
    expect(launchesText({ v2: 3, v3: 1, infinity: 0 })).toBe('4 (v2 3, v3 1)');
    expect(launchesText({})).toBe('0');
    expect(launchesText(7)).toBe('7');
    expect(launchesText(undefined)).toBe('?');
  });
});

describe('/sell parsing', () => {
  const rows = [
    { id: '1', token: '0xabc1230000000000000000000000000000000001', symbol: 'PQSP' },
    { id: '2', token: '0xabc9990000000000000000000000000000000002', symbol: 'DUP' },
    { id: '3', token: '0xdef0000000000000000000000000000000000003', symbol: 'dup' },
  ];
  it('reads target and percent', () => {
    expect(parseSell('/sell PQSP 50')).toEqual({ target: 'PQSP', pct: 50 });
    expect(parseSell('/sell@lh_bot pqsp all')).toEqual({ target: 'pqsp', pct: 100 });
    expect(parseSell('/sell PQSP 25%')).toEqual({ target: 'PQSP', pct: 25 });
    for (const bad of ['/sell', '/sell PQSP', '/sell PQSP 0', '/sell PQSP 101', '/sell PQSP 2.5', '/sell a b c']) expect(parseSell(bad)).toHaveProperty('error');
  });
  it('matches symbol or address prefix, refuses ambiguity', () => {
    expect(matchPosition(rows, 'pqsp')).toEqual({ hit: rows[0] });
    expect(matchPosition(rows, '0xabc123')).toEqual({ hit: rows[0] });
    expect(matchPosition(rows, '0xabc')).toHaveProperty('error'); // prefix too short
    expect(matchPosition(rows, 'DUP')).toHaveProperty('error'); // two symbols
    expect(matchPosition(rows, 'NONE')).toHaveProperty('error');
  });
});
