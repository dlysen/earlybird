# Red-flag study: what rugs and traps have in common

Generated 2026-12-11T04:08 UTC by `pnpm --filter @lh/replay redflags`. 7982 recorded launches since 2026-12-04T23:43 UTC; 7019 with a traced creator (public RPC keeps ~12 h of logs, ~75 min of state).

**Base rate: 90% of all launches end with the LP pulled, the pool drained or us trapped.** "It rugged" alone separates nothing; what helps is recognising *who and what* is behind a launch before entry. Lane ROI = average return of the shadow-lp paper lane on the launches it entered (count in brackets).

## Token address suffix
| Suffix | Launches | Rugged / trapped | Trapped us | Lane ROI (shadow-lp) | 7777 |
|---|---|---|---|---|---|
| `7777` | 2991 | 95% | 299 | +14% (955) | 2991 |
| `ffff` | 296 | 95% | 0 | – (0) | 0 |
| `9999` | 15 | 80% | 0 | +26% (10) | 0 |
| `4444` | 12 | 25% | 0 | – (0) | 0 |
| `6666` | 12 | 8% | 0 | – (0) | 0 |
| `c777` | 10 | 100% | 0 | -10% (6) | 0 |
| `6402` | 8 | 88% | 0 | – (0) | 0 |

## Code templates (runtime code fingerprint, metadata stripped)
| Fingerprint | Launches | Rugged / trapped | Trapped us | Lane ROI (shadow-lp) | 7777 |
|---|---|---|---|---|---|
| `0x63ad52…63bb` | 2987 | 100% | 299 | +14% (983) | 2726 |
| `0x186e07…7c56` | 846 | 99% | 28 | -1% (726) | 0 |
| `0x5417dd…ac75` | 668 | 100% | 0 | – (0) | 0 |
| `0x21484d…d6db` | 463 | 100% | 12 | +0% (392) | 0 |
| `0xa825db…6641` | 456 | 100% | 17 | -12% (198) | 0 |
| `0x32edd3…b206` | 335 | 0% | 0 | – (0) | 0 |
| `0xcde07d…da02` | 324 | 99% | 11 | +1% (272) | 0 |
| `0xeecee9…6dc8` | 312 | 100% | 0 | – (0) | 0 |
| `0x758b9e…ca51` | 215 | 100% | 21 | +22% (169) | 0 |
| `0x9a1618…e365` | 128 | 4% | 0 | – (0) | 128 |
| `0x36a121…4b69` | 112 | 100% | 5 | +32% (97) | 0 |
| `0x3c54ce…87f6` | 103 | 100% | 4 | +32% (7) | 3 |
| `0xa1a4af…e75a` | 102 | 100% | 0 | – (0) | 0 |
| `0x0b8925…7aee` | 76 | 99% | 4 | +50% (70) | 0 |
| `0xb4c4a4…3358` | 63 | 0% | 0 | – (0) | 0 |

## Launcher (the contract the token-creation tx called)
| Launcher | Launches | Rugged / trapped | Trapped us | Lane ROI (shadow-lp) | 7777 |
|---|---|---|---|---|---|
| plain deploy (no launcher) | 3773 | 90% | 116 | +57% (2048) | 13 |
| `0x37dc44b63a0a31058a72ab0b5e53e20a1716395e` | 2963 | 100% | 298 | +14% (978) | 2708 |
| `0xd6ca28e6718962eba066c52a01dea65b1769416d` | 99 | 100% | 4 | +32% (7) | 3 |
| `0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0` | 57 | 7% | 0 | – (0) | 57 |
| `0x90497450f2a706f1951b5bdda52b4e5d16f34c06` | 18 | 0% | 0 | – (0) | 18 |
| `0xebe7b6c1089d9f72ad07f34e36d898e44e5e27f3` | 9 | 11% | 0 | – (0) | 0 |
| `0x5c952063c7fc8610ffdb798152d69f0b9550762b` | 6 | 0% | 0 | – (0) | 0 |
| `0x7f878cf7db8ee1f91dec8e467803a9bc14d8c7cc` | 5 | 20% | 1 | +20% (5) | 0 |
| `0xeea6c3bfb29fd9a35380438956bae7b109c63d85` | 5 | 0% | 0 | – (0) | 0 |
| `0x070e71483e07b219b0509193a885e514fe4aa33e` | 4 | 0% | 0 | – (0) | 0 |

## Who is behind them

- **Creators are throwaway wallets:** 5376 different creators made 7019 traced launches; the creator also added the LP in 6565 of them. Blocking only creators catches little.
- **Funders link them (hop chain):** 2098 launches were funded by a wallet that had *earlier* created or added LP to another launch here: launch A, rug, fund a fresh wallet, launch B. Flagging creators, LP adders **and** funders of every rug catches the next hop.
- Funders that paid several creators:

| Funder | Launches | Rugged / trapped | Trapped us | Lane ROI (shadow-lp) | 7777 |
|---|---|---|---|---|---|
| `0x75f6960287bdd6ee05e15d5240086180b51c8b74` | 402 | 100% | 18 | -2% (325) | 0 |
| `0x7f00b56e1b3497cd06815244a93c64013a5c9fe8` | 344 | 100% | 0 | – (0) | 0 |
| `0xd76a9c0acd9de25ba19eb064b8c647e7eec29ec4` | 251 | 100% | 0 | – (0) | 0 |
| `0x0ca1728491311b8cf5abbc2fcd2f9d83ffa9d808` | 244 | 99% | 4 | -4% (214) | 0 |
| `0x290e96fe9d4c0b910d657404cb2a8f04203b1b93` | 156 | 99% | 2 | +2% (146) | 0 |
| `0x238d7170f309a55b87a144a341bd6105897082ca` | 121 | 100% | 0 | – (0) | 0 |
| `0x1ac2c5ddd9e7624ca28ea13078416b50a34545b4` | 119 | 100% | 0 | – (0) | 0 |
| `0xde8eb937cb5475eee5ac96dce6ba2d18e439c473` | 84 | 100% | 0 | – (0) | 0 |
| `0x59451b5d94d40db6b31ae612304c2032d55aad5a` | 56 | 100% | 0 | – (0) | 0 |
| `0x0f0a8d2567d80553445ef202877dfa5e8a4d225b` | 53 | 100% | 0 | – (0) | 0 |

## Flags this study adds (`--seed`)

suffix 1 · token 2 · code 6 · launcher 1 · wallet 5670 (2101 funders skipped: more than 5000 txs, likely an exchange).

Code templates and launchers are flagged only when they mostly rug **and** hurt us (≥ 10% trapped, or lane ROI under +20%); a common template that also carries the winners stays allowed. Every flag can be disabled on the dashboard (Red flags page). From now on the engine traces every launch and auto-flags the wallets behind each new rug or trap.

- `suffix` `7777`: study: 2991 launches, 95% rugged/trapped
- `token` `0xb30e557bd72f00e34e6eea0634186f6f6eed7777`: study: owner example (GrokBot)
- `token` `0x1ed98ebd4eb0fa1f3e3327a713f8321918c47777`: study: owner example (GrokBot)
- `code` `0x63ad5291cdef5d82cddf8e5d8d4c48bd6ad1de2394616ab66a6c6c6cceae63bb`: study: code template, 2987 launches, 100% rugged, 299 trapped us, lane ROI +14%
- `code` `0x186e0739d4f28420b7e433c84729acc00755dcc7d96966cce9b06b584f647c56`: study: code template, 846 launches, 99% rugged, 28 trapped us, lane ROI -1%
- `code` `0x21484d307ef7043e2c7a7e747cc35c7e7e59cb7974ee9056ac2157dddb20d6db`: study: code template, 463 launches, 100% rugged, 12 trapped us, lane ROI +0%
- `code` `0xa825db4c628a1facd44eda490340c723ff74984339da008fd75937588bd36641`: study: code template, 456 launches, 100% rugged, 17 trapped us, lane ROI -12%
- `code` `0xcde07d33d3d4691de74a679ea51d02cb12c10172ea3dca7fdc842dfc37e7da02`: study: code template, 324 launches, 99% rugged, 11 trapped us, lane ROI +1%
- `code` `0x2b02b533df459a28b5b73e3935b17a5b4bd9fb1126b407735ba46fbd5cfedbc6`: study: code template, 17 launches, 88% rugged, 5 trapped us, lane ROI -42%
- `launcher` `0x37dc44b63a0a31058a72ab0b5e53e20a1716395e`: study: launcher, 2963 launches, 100% rugged, 298 trapped us, lane ROI +14%
