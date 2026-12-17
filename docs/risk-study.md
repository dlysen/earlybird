# Phase 4 risk study (2026-12-06)

Entry set: **shadow-lp-fast** closed/trapped trades (LIVE's entries). 742 of 742 trades with features (0 failed to fetch). Holder features rebuilt from Transfer logs at the entry block; bytecode from today's code. The sim features (transfer tax, large-size buy/sell) need entry-block state and are recorded live from now on.

- **fast rug** = trapped or emergency exit within 60 s of entry; **rug** = the same at any time; **trap** = TRAPPED.
- ROI = lane PnL / cost on that subset. A good rule refuses a subset with a high rug rate **and** a ROI below the kept set.

**All trades:** n 742 · fast rug 23% · rug 43% · trapped 16% · win 59% · ROI +33%

| Signal | Refused n | Refused fast rug | Refused rug | Refused trap | Refused win | Refused ROI | Kept n | Kept fast rug | Kept ROI | Kept PnL change |
|---|---|---|---|---|---|---|---|---|---|---|
| ANY: early-sells, first3>=3, late-entry | 29 | 59% | 79% | 28% | 14% | -84% | 713 | 21% | +39% | +0.01087 BNB |
| ANY: early-sells, first3>=3 | 25 | 68% | 84% | 24% | 12% | -87% | 717 | 21% | +38% | +0.00962 BNB |
| mark early-sells | 20 | 65% | 85% | 25% | 10% | -92% | 722 | 21% | +38% | +0.00916 BNB |
| sells before entry ≥ 1 | 20 | 65% | 85% | 25% | 10% | -92% | 722 | 21% | +38% | +0.00916 BNB |
| mark late-entry | 9 | 11% | 67% | 56% | 22% | -76% | 733 | 23% | +35% | +0.00397 BNB |
| blocks since LP add ≥ 10 | 9 | 11% | 67% | 56% | 22% | -76% | 733 | 23% | +35% | +0.00397 BNB |
| mark first3>=3 | 15 | 80% | 80% | 7% | 13% | -79% | 727 | 21% | +35% | +0.00349 BNB |
| buyers in LP block +2 ≥ 3 | 15 | 80% | 80% | 7% | 13% | -79% | 727 | 21% | +35% | +0.00349 BNB |
| blocks since LP add ≥ 50 | 8 | 13% | 63% | 50% | 25% | -70% | 734 | 23% | +34% | +0.00296 BNB |
| top-10 share ≥ 20% | 17 | 47% | 53% | 6% | 18% | -28% | 725 | 22% | +34% | +0.00101 BNB |
| top-1 share ≥ 20% | 8 | 0% | 13% | 13% | 25% | +12% | 734 | 23% | +33% | −0.00021 BNB |
| mark top10>50 | 7 | 0% | 14% | 14% | 29% | +14% | 735 | 23% | +33% | −0.00023 BNB |
| mark top1>20 | 7 | 0% | 14% | 14% | 29% | +14% | 735 | 23% | +33% | −0.00023 BNB |
| top-10 share ≥ 30% | 7 | 0% | 14% | 14% | 29% | +14% | 735 | 23% | +33% | −0.00023 BNB |
| top-10 share ≥ 50% | 7 | 0% | 14% | 14% | 29% | +14% | 735 | 23% | +33% | −0.00023 BNB |
| mark insider>5 | 6 | 0% | 17% | 17% | 17% | +18% | 736 | 23% | +33% | −0.00025 BNB |
| insider share ≥ 1% | 6 | 0% | 17% | 17% | 17% | +18% | 736 | 23% | +33% | −0.00025 BNB |
| insider share ≥ 5% | 6 | 0% | 17% | 17% | 17% | +18% | 736 | 23% | +33% | −0.00025 BNB |
| insider share ≥ 10% | 6 | 0% | 17% | 17% | 17% | +18% | 736 | 23% | +33% | −0.00025 BNB |
| early-holder share ≥ 40% | 5 | 0% | 20% | 20% | 20% | +22% | 737 | 23% | +33% | −0.00026 BNB |
| early-holder share ≥ 20% | 7 | 0% | 14% | 14% | 29% | +40% | 735 | 23% | +33% | −0.00063 BNB |
| mark early>20 | 6 | 0% | 17% | 17% | 33% | +46% | 736 | 23% | +33% | −0.00065 BNB |
| insider share ≥ 0.01% | 66 | 15% | 38% | 18% | 55% | +15% | 676 | 23% | +35% | −0.00345 BNB |
| top-1 share ≥ 10% | 17 | 47% | 53% | 6% | 18% | +242% | 725 | 22% | +30% | −0.00921 BNB |
| buyers in LP block +2 ≥ 2 | 318 | 34% | 49% | 21% | 54% | +19% | 424 | 14% | +41% | −0.01992 BNB |
| no owner getter | 653 | 24% | 43% | 15% | 60% | +10% | 89 | 16% | +158% | −0.02270 BNB |
| holders at entry ≥ 20 | 366 | 34% | 52% | 20% | 54% | +23% | 376 | 12% | +42% | −0.02850 BNB |
| holders at entry ≥ 50 | 366 | 34% | 52% | 20% | 54% | +23% | 376 | 12% | +42% | −0.02850 BNB |
| holders < 10 | 373 | 12% | 35% | 12% | 64% | +42% | 369 | 34% | +23% | −0.05583 BNB |
| code size (bytes) ≥ 2000 | 374 | 12% | 35% | 12% | 64% | +42% | 368 | 34% | +23% | −0.05650 BNB |
| top-10 share ≥ 10% | 25 | 40% | 52% | 20% | 40% | +776% | 717 | 22% | +9% | −0.06359 BNB |
| top-1 share ≥ 3% | 25 | 40% | 52% | 20% | 40% | +776% | 717 | 22% | +9% | −0.06359 BNB |
| top-1 share ≥ 5% | 23 | 43% | 52% | 17% | 39% | +915% | 719 | 22% | +8% | −0.06406 BNB |
| early-holder share ≥ 1% | 14 | 14% | 29% | 29% | 64% | +1274% | 728 | 23% | +7% | −0.06624 BNB |
| early-holder share ≥ 10% | 14 | 14% | 29% | 29% | 64% | +1274% | 728 | 23% | +7% | −0.06624 BNB |
| code size (bytes) ≥ 4000 | 16 | 13% | 25% | 25% | 69% | +952% | 726 | 23% | +7% | −0.06661 BNB |
| code size (bytes) ≥ 8000 | 13 | 15% | 31% | 31% | 85% | +1041% | 729 | 23% | +7% | −0.06664 BNB |
| blocks since LP add ≥ 3 | 422 | 15% | 35% | 12% | 64% | +72% | 320 | 33% | +7% | −0.07429 BNB |
| holders at entry ≥ 5 | 378 | 33% | 51% | 21% | 54% | +63% | 364 | 12% | +2% | −0.08233 BNB |

Sorted by what refusing the subset would have saved (most first). "Kept PnL change" = PnL of the refused trades, removed from the lane.

## Stability of the candidate rules (first half / second half by time)

| Rule | Half | Refused n | Refused rug | Refused ROI | Kept ROI | Lane ROI without the rule |
|---|---|---|---|---|---|---|
| ANY: early-sells, first3>=3, late-entry | 1st | 14 | 86% | -89% | +39% | +32% |
| ANY: early-sells, first3>=3, late-entry | 2nd | 15 | 73% | -64% | +39% | +35% |
| ANY: early-sells, first3>=3 | 1st | 11 | 91% | -94% | +38% | +32% |
| ANY: early-sells, first3>=3 | 2nd | 14 | 79% | -68% | +39% | +35% |
