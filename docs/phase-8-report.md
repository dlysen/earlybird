# Phase 8 report: replay of recorded launches

Generated 2026-12-05T13:53 UTC by `pnpm --filter @lh/replay report`.
Data: 258 V2/WBNB launches with a reserve path (2026-12-04T23:56 → 2026-12-05T12:35 UTC), 196 with a verdict; 207 without a path yet.
Size 0.001 BNB per trade, gas 0.0000075 BNB per tx, entry 2 blocks (~0.9 s) after the launch block, exits filled on the next block (as the paper manager).

**Fill modes.** *Optimistic* = the paper manager: an emergency exit sells into whatever is left. *Conservative* = an emergency exit into a pool with < 10% of its entry BNB gets nothing (the rugger or faster bots took it, or the sell no longer works). Real results sit between the two, closer to conservative.

**Known limits.** Entry-time reasons come from saved verdicts; some were overwritten by engine restarts before the 2026-12-05 fix (they then read as later reasons). Taxes come from the paper positions where one existed, else 0. A token is treated as unsellable if a paper lane got TRAPPED on it or our entry sim / scam-template check failed it (sell returns nothing). Our buy does not move the replayed pool (dust size).

## 1. Calibration: replay vs the paper lanes

Same launches, current exits, optimistic fills (the paper manager's model). Close agreement means the replay can be trusted for the grid below.

| Lane | Launches | Paper avg | Replay avg | Paper median | Replay median | Same sign |
|---|---|---|---|---|---|---|
| shadow-lp | 161 | 151% | 102% | 4% | -14% | 76% |
| shadow-open | 161 | 150% | 102% | 4% | -14% | 76% |
| safe | 1 | -40% | -38% | -40% | -38% | 100% |

## 2. Current exits, per lane

| Lane | Fill | Trades | Win % | Total BNB | Total w/o best 2 | Avg % | Median x | Emergency exits | Unsellable |
|---|---|---|---|---|---|---|---|---|---|
| safe | optimistic | 1 | 0% | -0.00038 | +0.00000 | -38% | -0.38 | 0 | 0 |
| safe | conservative | 1 | 0% | -0.00038 | +0.00000 | -38% | -0.38 | 0 | 0 |
| shadow-lp | optimistic | 161 | 34% | +0.16430 | -0.01420 | 102% | -0.14 | 106 | 37 |
| shadow-lp | conservative | 161 | 27% | -0.05725 | -0.06251 | -36% | -1.02 | 106 | 37 |
| shadow-open | optimistic | 161 | 34% | +0.16430 | -0.01420 | 102% | -0.14 | 106 | 37 |
| shadow-open | conservative | 161 | 27% | -0.05725 | -0.06251 | -36% | -1.02 | 106 | 37 |
| every launch | optimistic | 241 | 31% | +0.13874 | -0.03975 | 58% | -0.17 | 162 | 56 |
| every launch | conservative | 241 | 25% | -0.09488 | -0.10014 | -39% | -1.02 | 162 | 56 |

## 3. Entry speed (every launch, current exits, conservative)

| Entry delay | Trades | Win % | Total BNB | Total w/o best 2 |
|---|---|---|---|---|
| 1 blocks (~0.5 s) | 241 | 25% | -0.09489 | -0.10015 |
| 2 blocks (~0.9 s) | 241 | 25% | -0.09488 | -0.10014 |
| 5 blocks (~2.3 s) | 241 | 25% | -0.09488 | -0.10014 |
| 10 blocks (~4.5 s) | 241 | 25% | -0.09489 | -0.10014 |
| 20 blocks (~9.0 s) | 241 | 24% | -0.09807 | -0.10333 |
| 40 blocks (~18.0 s) | 242 | 22% | -0.10742 | -0.11234 |
| 130 blocks (~58.5 s) | 244 | 15% | -0.13597 | -0.14007 |

## 4. Exit grid: best settings by conservative total without the best 2 trades

1080 combinations (entry sets × liquidity ≥ 0 or 10 BNB × 5 ladders × 4 stop-losses × 3 trails × 3 hold times). Ranking leaves out each setting's 2 best trades, so one lucky token can't win it.

| # | Entries | Min liq | Exits | Trades | Win % | Median x | Conservative | w/o best 2 | Optimistic |
|---|---|---|---|---|---|---|---|---|---|
| 1 | every launch | – | TP 3:0.75 · SL 25% · trail 30% · hold 10m | 241 | 58% | 0.20 | +0.19646 | +0.05335 | +0.20494 |
| 2 | every launch | – | TP 3:0.75 · SL 70% · trail 30% · hold 10m | 241 | 58% | 0.20 | +0.19641 | +0.05330 | +0.20490 |
| 3 | every launch | – | TP 3:0.75 · SL 35% · trail 30% · hold 10m | 241 | 58% | 0.20 | +0.19637 | +0.05325 | +0.20485 |
| 4 | every launch | – | TP 3:0.75 · SL 50% · trail 30% · hold 10m | 241 | 58% | 0.20 | +0.19622 | +0.05311 | +0.20471 |
| 5 | every launch | – | TP 3:0.75 · SL 25% · trail 20% · hold 10m | 241 | 58% | 0.20 | +0.18056 | +0.05246 | +0.18905 |
| 6 | every launch | – | TP 3:0.75 · SL 70% · trail 20% · hold 10m | 241 | 58% | 0.20 | +0.18051 | +0.05241 | +0.18900 |
| 7 | every launch | – | TP 3:0.75 · SL 35% · trail 20% · hold 10m | 241 | 58% | 0.20 | +0.18047 | +0.05237 | +0.18895 |
| 8 | every launch | – | TP 3:0.75 · SL 25% · trail 50% · hold 10m | 241 | 58% | 0.20 | +0.19545 | +0.05234 | +0.20393 |
| 9 | every launch | – | TP 3:0.75 · SL 70% · trail 50% · hold 10m | 241 | 58% | 0.20 | +0.19540 | +0.05229 | +0.20389 |
| 10 | every launch | – | TP 3:0.75 · SL 35% · trail 50% · hold 10m | 241 | 58% | 0.20 | +0.19536 | +0.05224 | +0.20384 |
| 11 | every launch | – | TP 3:0.75 · SL 50% · trail 20% · hold 10m | 241 | 58% | 0.20 | +0.18032 | +0.05222 | +0.18881 |
| 12 | every launch | – | TP 3:0.75 · SL 50% · trail 50% · hold 10m | 241 | 58% | 0.20 | +0.19521 | +0.05210 | +0.20370 |
| 13 | shadow-lp | – | TP 3:0.75 · SL 25% · trail 30% · hold 10m | 161 | 60% | 0.33 | +0.18570 | +0.04259 | +0.19262 |
| 14 | shadow-lp | – | TP 3:0.75 · SL 35% · trail 30% · hold 10m | 161 | 60% | 0.33 | +0.18570 | +0.04259 | +0.19262 |
| 15 | shadow-lp | – | TP 3:0.75 · SL 50% · trail 30% · hold 10m | 161 | 60% | 0.33 | +0.18570 | +0.04259 | +0.19262 |

Best setting per entry set:

- shadow-lp: rank 13 · TP 3:0.75 · SL 25% · trail 30% · hold 10m · 161 trades · win 60% · conservative +0.18570 (w/o best 2 +0.04259) · optimistic +0.19262
- shadow-open: rank 17 · TP 3:0.75 · SL 25% · trail 30% · hold 10m · 161 trades · win 60% · conservative +0.18570 (w/o best 2 +0.04259) · optimistic +0.19262
- every launch: rank 1 · TP 3:0.75 · SL 25% · trail 30% · hold 10m · 241 trades · win 58% · conservative +0.19646 (w/o best 2 +0.05335) · optimistic +0.20494

Current exits (TP 2:0.5,4:0.25 · SL 35% · trail 30% · hold 60m) for comparison:

- shadow-lp: rank 820 of 1080 · 161 trades · conservative -0.05725 (w/o best 2 -0.06251) · optimistic +0.16430
- shadow-open: rank 824 of 1080 · 161 trades · conservative -0.05725 (w/o best 2 -0.06251) · optimistic +0.16430
- every launch: rank 1046 of 1080 · 241 trades · conservative -0.09488 (w/o best 2 -0.10014) · optimistic +0.13874

Settings with a positive conservative total without the best 2: **167 of 1080** (with ≥ 10 trades).

