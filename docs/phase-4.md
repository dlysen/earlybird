# Phase 4 — Risk engine (2026-12-06)

Measure first, enforce only what the data proves. Earlier pieces of the risk engine were already live:
the paper round-trip sim (honeypot + buy/sell tax, `execution/paperSim.ts`), mint / LP lock / proxy /
scam-template checks (`risk/launchChecks.ts`), ownership (`risk/ownership.ts`), origin trace and red
flags (`risk/origin.ts`, `risk/redflags.ts`) and source verification (`risk/verified.ts`). This phase
adds the missing spec §7.2 checks, a score, a per-launch record and the study that picks the rules.

## What was added

| Piece | File | What it does |
|---|---|---|
| Holders at entry | `apps/engine/src/risk/holders.ts` | From the token's Transfer logs only (works live and for past launches): LP block, bundled buyers in the LP block / LP block + 2, sells before entry, top-1 / top-10, insider (creator, LP adder, funder) and early-holder shares, blocks since the LP add |
| Bytecode scan | `apps/engine/src/risk/static.ts` | Opcode walk (PUSH data skipped) collecting PUSH4 selectors; owner powers: blacklist, fee setter, limits, pause, exclude-from-fee, trading switch, mint, ownable / renounce; DELEGATECALL / SELFDESTRUCT |
| Fuller sell sim | `apps/engine/src/risk/limits.ts` | Transfer tax (send half to a second wallet), large-size buy and sell (`RISK_BIG_BNB`, default 0.05 BNB) for max-tx / size-dependent traps |
| Score + record | `apps/engine/src/risk/features.ts` | Marks and a 0–100 score; one `risk_features` row per launch (migration 011) |
| Rules | `RISK_RULES` (.env) | Marks listed there refuse the real book (paper + LIVE) and the `shadow-lp-risk` lane; every other lane ignores them |
| Study | `apps/replay/src/risk-study.ts` → `docs/risk-study.md` | Backfills the features for every past shadow-lp-fast trade and scores each signal |

Features run in parallel with the red-flag origin trace, once per launch (refreshed after 20 s), and
are skipped for launches no lane can take (NEVER reasons). An entry waits for them at most
`RISK_WAIT_MS` (3 s), and only when `RISK_RULES` is set; missing features never block.

## Study result (742 shadow-lp-fast trades, LIVE's entry set)

The bytecode powers never fired: these launches are launchpad template tokens with no owner functions.
Top-10 / insider / early-holder shares did not separate rugs from winners either: the refused subsets
were small and mostly profitable.

Three signals marked the fast rugs:

| Mark | Meaning | Refused | Rugged | Refused ROI |
|---|---|---|---|---|
| `early-sells` | someone sold into the pool before our entry | 20 | 85% | −92% |
| `first3>=3` | 3+ wallets bought in the LP block + 2 (bundled snipers) | 15 | 80% | −79% |
| `late-entry` | 10+ blocks after the LP add | 9 | 67% | −76% |
| **any of the three** | | **29 (4%)** | **79%** | **−84%** |

Lane ROI with the rule: +33% → **+39%**. It holds on both halves by time (+32% → +39%, +35% → +39%).
Enforced from 2026-12-06: `RISK_RULES=early-sells,first3>=3,late-entry`.

Small samples (9–20 trades per signal): `shadow-lp-risk` vs `shadow-lp` checks the rule out of sample.
Re-run the study as data grows: `pnpm --filter @lh/replay risk` (incremental, cached in `data/replay`).

## Latency

Feature computation, measured per step on recent launches: logs 0.3–0.5 s, code 0.1–0.2 s, size sim 0.15–0.2 s, in parallel. The log window starts 400 blocks before detection (the first live run used 9k blocks and took 10–18 s); most of it is
`eth_getLogs` on the public RPC (`ORIGIN_RPC_URL`). It overlaps the origin trace the red flags already
wait for, so entries are not delayed much further. The spec's 80 ms p95 needs our own node (local logs
and sims); the engine logs `[risk] … p50 / p95` every minute to track it.

## Not done / next
- Sim features (transfer tax, large-size buy/sell) cannot be backfilled (they need entry-block state):
  they are recorded live from now on, so the next study can score them.
- Reputation across launches stays in the red flags (wallet / code / launcher); no separate score.
- Infinity hook-permission checks are not needed while entries are V2 only.
