import { describe, expect, it } from 'vitest';
import type { RoundTrip } from '../execution/paperSim';
import { SellProbes, type Probe } from './probes';

const pos = { launchId: 'l1', token: '0x00000000000000000000000000000000000000aa' as const, openedAt: 1_000, lastMultiple: 1.5, peakMultiple: 2 };
const ok: RoundTrip = { ok: true, qty: 1n, bnbBack: 1n, buyTaxBps: 0, sellTaxBps: 300, roundTripBps: 50, gasBuy: 1, gasSell: 1 };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('sell probes', () => {
  it('shares one sim per token across lanes within maxAge and records it once', async () => {
    const rec: Probe[] = [];
    const p = new SellProbes(5_000, (x) => rec.push(x));
    let runs = 0;
    const run = async () => (runs++, ok);
    await p.sim(pos, 10n, run, false, 2_000);
    await p.sim(pos, 11n, run, false, 4_000); // another lane, same token: shared
    await p.sim(pos, 12n, run, true, 4_500); // a planned exit: always fresh
    await p.sim(pos, 13n, run, false, 9_600); // aged out
    await flush();
    expect(runs).toBe(3);
    expect(rec.map((r) => r.block)).toEqual([10n, 12n, 13n]);
    expect(rec[0]).toMatchObject({ kind: 'sell-sim', ok: true, sellTaxBps: 300, heldMs: 1_000, multiple: 1.5, peak: 2 });
  });

  it('records a failing sell with its stage, and the first emergency per token only', async () => {
    const rec: Probe[] = [];
    const p = new SellProbes(5_000, (x) => rec.push(x));
    await p.sim(pos, 5n, async () => ({ ok: false, stage: 'sell', error: 'TransferHelper: TRANSFER_FROM_FAILED' }) as RoundTrip, false, 2_000);
    p.emergency(pos, 6n, 'pool BNB fell 99% in one block', 3_000);
    p.emergency(pos, 7n, 'pool BNB 99% below entry', 3_500);
    await flush();
    expect(rec).toHaveLength(2);
    expect(rec[0]).toMatchObject({ ok: false, stage: 'sell', detail: 'TransferHelper: TRANSFER_FROM_FAILED' });
    expect(rec[1]).toMatchObject({ kind: 'emergency', block: 6n, heldMs: 2_000 });
  });
});
