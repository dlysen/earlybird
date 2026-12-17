import { describe, expect, it } from 'vitest';
import { Guards } from './guards';

describe('Guards node-lag breaker', () => {
  it('pauses above the limit and resumes at or below it, logging each transition once', () => {
    const logs: string[] = [];
    const g = new Guards(2, (m) => logs.push(m));
    g.observeNodeLag(1);
    expect(g.entriesAllowed).toBe(true);
    g.observeNodeLag(3);
    g.observeNodeLag(5);
    expect(g.entriesAllowed).toBe(false);
    expect(g.pausedFor).toEqual(['node-lag']);
    g.observeNodeLag(2);
    expect(g.entriesAllowed).toBe(true);
    expect(logs).toHaveLength(2);
  });

  it('applies caps, the kill switch and the trapped streak to entries only', () => {
    const logs: string[] = [];
    const E = 10n ** 18n;
    const g = new Guards(2, (m) => logs.push(m), { maxOpen: 2, maxDailySpendWei: E, maxDailyLossWei: E / 2n, trappedStreak: 2 });
    expect(g.entryBlock(E / 4n, 0)).toBeNull();
    expect(g.entryBlock(E / 4n, 2)).toBe('max-open-positions');
    g.onEntry((E * 9n) / 10n);
    expect(g.entryBlock(E / 4n, 0)).toBe('daily-spend-cap');
    g.setKill(true);
    expect(g.entryBlock(1n, 0)).toBe('paused:kill-switch');
    g.setKill(false);
    g.onClose(-1n, true);
    g.onClose(-1n, true);
    expect(g.pausedFor).toContain('trapped-streak');
    g.clearTrapped();
    g.onClose(-(E / 2n), false);
    expect(g.pausedFor).toEqual(['daily-loss']);
  });
});

describe('Guards daily caps across restarts', () => {
  const caps = { maxOpen: 5, maxDailySpendWei: 20n, maxDailyLossWei: 10n, trappedStreak: 3 };
  it("seeds today's spend and loss; an old loss over the cap re-pauses at once", () => {
    const logs: string[] = [];
    const g = new Guards(2, (m) => logs.push(m), caps);
    const today = new Date().toISOString().slice(0, 10);
    g.seed({ day: today, spentWei: 18n, realizedWei: -12n });
    expect(g.entryBlock(1n, 0)).toBe('paused:daily-loss');
    expect(logs.some((l) => l.startsWith('PAUSE') && l.includes('before restart'))).toBe(true);
  });

  it('counts seeded spend against the spend cap, and ignores a seed from another day', () => {
    const g = new Guards(2, () => {}, caps);
    g.seed({ day: '2000-01-01', spentWei: 100n, realizedWei: -100n });
    expect(g.entryBlock(1n, 0)).toBeNull();
    g.seed({ day: new Date().toISOString().slice(0, 10), spentWei: 19n, realizedWei: 0n });
    expect(g.entryBlock(2n, 0)).toBe('daily-spend-cap');
  });
});
