# EarlyBird — Milestones

**Project Status:** 🟡 Multi-user executor + user page built and tested on a fork; hosting and testnet deploy next
**Last Updated:** 2026-12-17
**Next Session Focus:** user dApp page and dashboard Users page; N-4 proposal watcher; calibrate feePerTrade; testnet deploy

## Current State (2026-12-17)
- Cloned from ntls. The single-owner executor is replaced by `EarlyBirdExecutor` (multi-user: approve USDT → risk per trade → BNB gas credit → pooled buyFor/sellLot by the operator). See `docs/multi-user.md`.
- Forge 43/43, vitest 301/301, tsc clean (except apps/web, not checked), `multiuser-smoke.ts` passes end to end on an anvil fork.
- Audited twice. Open residuals: M-1 (operator sells have no price floor), N-2 (weak minTokensPerUsdt floor), N-4 (needs a proposal watcher).
- Not deployed, not committed, no git repo yet, DB not provisioned.

## Next Session Checklist
- [x] User page `apps/user` (approve / risk / gas / status / positions / exit / pause / claim), browser-tested on a fork 2026-12-17
- [ ] User page: WalletConnect (Reown project id), trade history, hosting
- [ ] Dashboard Users page + per-user PnL from Joined/Paid
- [ ] Watcher on RolesProposed / LotPoolProposed (pause + alert + exit before ETA)
- [ ] Signer price floor per buy (N-2)
- [ ] feePerTrade calibrated on live gas; `make db-create PROJECT=earlybird`; NAS anvil deploy
- [ ] git init + own GitHub repo (when the owner says)

---

# Inherited from ntls (history below)

# LaunchHunter (ntls) — Milestones

**Project Status:** 🟢 Phase 3/9 ✅ — Phase 4 (Risk engine) next; dashboard shell started early
**Last Updated:** 2026-12-05
**Next Session Focus:** Phase 4 — risk engine (LHProbe via eth_call state override, static scan, scoring, p95 ≤ 80 ms)

---

## Phase Breakdown

### ✅ Phase 0: Project init
- [x] Folder structure per spec §5
- [x] Root monorepo config (pnpm workspace, turbo, tsconfig.base)
- [x] `.env.example`, `.gitignore`, `.dockerignore`
- [x] `docs/addresses.md` verification log
- [x] Git repo initialized (local only, no remote yet)

### ✅ Phase 1: Skeleton & chain plumbing (2026-12-05) — see `docs/phase-1.md`
- [x] Shared types, zod config, viem clients (WS + HTTP + fallback), BSC address book + on-chain verify
- [x] `ntls_dev` on shared MariaDB; migration 001 (10 tables); Drizzle schema; tracked migrate runner
- [x] Engine prints each head with lag; summary p50/p95; node-lag guard (lag p50 231 ms, 0 missed / 132)
- [ ] Docker compose / engine image built and run (needs sudo on NAS)

### ✅ Phase 2: Discovery (2026-12-05) — see `docs/phase-2.md`
- [x] V2, V3, Infinity CL/Bin, four.meme, Flap, trading-enabled sources → `LaunchEvent` via one router (quote filter, dedup, min-liquidity gate)
- [x] Sinks: NDJSON feed, MariaDB, Redis `lh:events`; engine heartbeat `lh:health`
- [x] 36 tests, 6 real mainnet fixtures
- [x] 1 h mainnet run: 65 launches, 0 missed heads, 0 sink drops, 0 decode errors
- [ ] Infinity Bin and four.meme official graduation path seen on-chain

### ✅ Phase 3: Contracts (2026-12-05) — see `docs/phase-3.md`
- [x] LHSwap routing (V2 / V3 / Infinity CL), LHExecutor, LHProbe (sim-only)
- [x] Honeypot fixtures (tax, blacklist, max-tx, transfer-blocked, revert hook, fee hook) all revert; normal + real CAKE fill
- [x] 38/38 BSC-fork tests (`contracts/test.sh`), gas reported, 9.8 KB runtime
- [x] solidity-auditor: H-1/H-2/L/I fixed (BNB-only quotes, proceeds to owner, route lock, cold-only re-point)
- [ ] Infinity Bin route; USDT-quoted buys; reentrant-token and return-delta-hook fixtures

### 🟡 Phase 6 (early): API + dashboard
- [x] Read-only API (`apps/api`, 127.0.0.1:8795): health, launches, stats, detail, `/ws`
- [x] Dashboard (`apps/web`, Lumen shell): live feed, token detail, control bar, settings; other pages are placeholders
- [x] Ownership / renounce detection: engine watcher, `token_ownership` table, API filter, feed badge + filter
- [x] Control endpoints with API_TOKEN + audit, kill switch and manual sells (dashboard + Telegram /sell) — docs/phase-6.md
- [x] Telegram alerts and commands
- [ ] Strategy & risk page + PUT /config; builders page; auth on read routes

### 🟡 Phase 7: Signer & live submission (started 2026-12-05) — see `docs/phase-7.md`
- [x] Signer service (keystore, policy, unix socket), signer client, nonce manager, parallel builder submitter, LiveExecutor
- [x] Deploy script; e2e on a private BSC fork (buy → sell → oversized buy refused)
- [x] LIVE wiring into trader/positions (LiveGate boot checks, live entries, live exits, TRAPPED after 3 failed sells)
- [x] Dashboard 2-step LIVE arm (code + "GO LIVE"), disarm, LIVE badges; Telegram cannot arm
- [ ] Builder URLs from official docs, builders page, owner wallet/deploy steps, BSC testnet run
- [ ] Builder URLs; owner: hot wallet keystore, secrets folder, mainnet executor deploy (approval)
- [ ] BSC testnet run, then dust mainnet

### ⏳ Phases 4–5, 8–9
See `CLAUDE.md` §12.

---

## Decisions
| Topic | Choice |
|---|---|
| Contracts toolchain | Foundry; source in `contracts/`, tests run from `chain/src/ntls/` + `chain/test/ntls/` (`/chain-test ntls`) |
| Database | Shared MariaDB, db `ntls_dev` / user `ntls`; Drizzle `mysql-core`; no DB container |

## Still Open
| Topic | Status |
|---|---|
| GitHub repo | Not created; PAT goes in `.env` |
| pnpm on NAS | Installed in `~/.local/bin` (pnpm 9.15.0); add to PATH |
| Docker verification | `sudo docker compose up -d redis`; `--profile engine up --build` |
| Official-docs address check | On-chain checks pass; docs check pending (`docs/addresses.md`) |

---

## Known Limitations
1. Dev runs use public RPCs (publicnode WS, bnbchain dataseed); the hot path needs its own node near the builders.
2. NAS DNS adds ~2 s per new connection (`RPC_TIMEOUT_MS=8000`).
3. API has no auth: bind to loopback only until Phase 6.
4. four.meme graduations are inferred (TokenCreate set + vanity suffix); the documented events never fired.

## Next Session Checklist
- [ ] Commit was local only: create GitHub repo, add remote
- [ ] Run Docker checks with sudo
- [ ] Check the dashboard on a phone
- [x] Early Phase 4 slice: ownership, mint simulation, LP lock (PinkLock), price/mcap; Safe/Risky/Rugged feed filter (docs/launch-checks.md)
- [ ] Phase 4: risk engine using LHProbe (state override from = 0x0), static scan, scoring; replay ≥ 200 launches
- [x] Phase 5 build: paper fills, entry rules, position manager (TP ladder, SL, trailing, time, liquidity-drop emergency), guards, Positions/PnL pages (docs/phase-5.md)
- [ ] Phase 5 gate: 48 h paper run → review PnL by profile and skip analytics, then tune
- [ ] Decide USDT-quoted launches: skip in strategy, or a cold-set USDT cap in the executor
