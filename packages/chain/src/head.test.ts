import { describe, expect, it } from 'vitest';
import { HeadMonitor, blockTimeMs, toHeadSample } from './head';
import type { PublicClient } from 'viem';

const blk = (n: bigint, ts: bigint, ms = 0) => ({
  number: n,
  hash: `0x${n.toString(16).padStart(64, '0')}` as const,
  timestamp: ts,
  mixHash: `0x${ms.toString(16).padStart(64, '0')}` as const,
});

describe('blockTimeMs', () => {
  it('adds the BEP-520 millisecond part from mixHash', () => {
    expect(blockTimeMs(blk(1n, 1796401360n, 950))).toBe(1796401360950);
  });
  it('ignores a mixHash that is not a ms remainder', () => {
    expect(blockTimeMs({ timestamp: 10n, mixHash: `0x${'ab'.repeat(32)}` })).toBe(10000);
  });
});

describe('toHeadSample', () => {
  it('computes lag, interval and gaps', () => {
    const a = toHeadSample(blk(100n, 1000n, 0), undefined, 1_000_120);
    expect(a.lagMs).toBe(120);
    expect(a.gap).toBe(0);
    expect(a.intervalMs).toBeUndefined();
    const b = toHeadSample(blk(103n, 1001n, 350), a, 1_001_400);
    expect(b.gap).toBe(2);
    expect(b.intervalMs).toBe(1280);
    expect(b.lagMs).toBe(50);
  });
});

describe('HeadMonitor.ingest', () => {
  it('counts missed blocks and ignores repeats', () => {
    const m = new HeadMonitor({ client: {} as PublicClient });
    m.ingest(blk(1n, 1n), 1000);
    m.ingest(blk(2n, 1n, 450), 1450);
    expect(m.ingest(blk(2n, 1n, 450), 1460)).toBeUndefined();
    m.ingest(blk(5n, 2n, 800), 2850);
    const s = m.summary();
    expect(s.heads).toBe(3);
    expect(s.missed).toBe(2);
    expect(s.reorgsOrRepeats).toBe(1);
    expect(m.latest?.number).toBe(5n);
  });
});
