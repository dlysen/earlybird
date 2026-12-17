# Exit sweep: take profit before the ruggers

Generated 2026-12-06T04:18 UTC by `apps/replay/src/exit-sweep.ts` (launches since 2026-12-06T04:00).
0 entered launches replayed (13 without a reserve path: run collect), 0 with a trap time (0 exact from sell probes). 0.001 BNB per trade, conservative emergency fills, SL 25%.

## 1. Hold time (sell 100% at 3x vs 75% at 3x)

| Max hold | 3x 100%: ROI | ex-top3 | win | tp / time / rug | 3x 75%: ROI | ex-top3 |
|---|---|---|---|---|---|---|
| 1 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 2 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 3 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 4 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 5 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 6 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 8 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 10 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |
| 15 min | +0% | +0% | 0% | 0 / 0 / 0 | +0% | +0% |

## 2. Take-profit level (sell 100%, 10 min)

| TP | ROI | ex-top3 | win |
|---|---|---|---|
| 1.1x | +0% | +0% | 0% |
| 1.2x | +0% | +0% | 0% |
| 1.3x | +0% | +0% | 0% |
| 1.5x | +0% | +0% | 0% |
| 2x | +0% | +0% | 0% |
| 2.5x | +0% | +0% | 0% |
| 3x | +0% | +0% | 0% |
| 4x | +0% | +0% | 0% |
| 5x | +0% | +0% | 0% |

## 3. When traps and rugs hit (seconds after entry)

| | 0–60 | 60–120 | 120–180 | 180–300 | 300–480 | 480–600 | > 600 |
|---|---|---|---|---|---|---|---|
| trap (sell stops working) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| rug (pool BNB < 50% of entry) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## 4. LIVE book: actual vs the same entries closed after 5 / 8 / 10 min

13 LIVE positions, 0 with a reserve path. Actual PnL of those: +0.00000 BNB.

| Exit | n | PnL BNB | ROI | win | tp / time / rug |
|---|---|---|---|---|---|
| 3x 100%, 5 min | 0 | +0.00000 | +0% | 0% | 0 / 0 / 0 |
| 3x 100%, 8 min | 0 | +0.00000 | +0% | 0% | 0 / 0 / 0 |
| 3x 100%, 10 min | 0 | +0.00000 | +0% | 0% | 0 / 0 / 0 |
| 3x 75% + trail, 10 min | 0 | +0.00000 | +0% | 0% | 0 / 0 / 0 |

Replays use the recorded pool reserves and the trap model above; real LIVE fills also pay builder latency and slippage.
