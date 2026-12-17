# Phase 2 — Discovery (2026-12-05)

**Gate (spec §12):** a 1-hour mainnet run logs a launch feed, and unit tests decode recorded fixture logs for each source. **Met.**

## What exists
| Area | Contents |
|---|---|
| `apps/engine/src/discovery` | Sources: `v2.ts` (PairCreated → Mint), `v3.ts` (PoolCreated → Initialize → Mint, single-sided adds flagged), `infinity.ts` (CL + Bin: Initialize → ModifyLiquidity/Mint, hook bitmap + names, fee notes), `launchpads.ts` (four.meme TokenCreate set + suffix fallback; Flap LaunchedToDEX with async quote resolution), `tradingEnabled.ts` (full-block scan for `enableTrading`-style selectors, confirmed by receipt + balance) |
| `router.ts` | `Discovery`: launchpad relabel → quote filter (WBNB / BNB / USDT; USD1 `null`) → dedup by token per class → min-liquidity gate (BNB-equivalent via `BnbPriceFeed`). Skip reasons counted: `dup`, `exotic-quote`, `min-liquidity`, `unpriced`, `removed`, `decode-error` |
| `src/sinks` | NDJSON feed file, MariaDB batched `INSERT IGNORE`, Redis publish on `lh:events`. All fire-and-forget, never awaited on the hot path |
| `src/main.ts` | Log subscription with silence watchdog, head monitor, 5-min summaries, 5 s heartbeat to Redis `lh:health` (TTL 15 s) |
| Tests | 36 vitest tests; 6 real mainnet fixtures (`__fixtures__/`, recorded by `pnpm --filter @lh/engine record-fixtures`) + synthetic logs for paths with no on-chain example yet |
| `apps/api` (early Phase 6) | Read-only Fastify: `GET /health`, `/launches`, `/launches/stats`, `/launches/:id`, `WS /ws` (Redis launches + health every 5 s). Binds `127.0.0.1:8795`, **no auth yet** |
| `apps/web` (early Phase 6) | Lumen shell (trading-hub port): live feed (history + WebSocket push), token detail, control bar (engine / mode / lag / stream pills, kill switch disabled), Settings; other pages are "Phase N" placeholders |

## 1-hour mainnet run (23:44 → 00:45 UTC+8, NAS + public RPCs)
| Metric | Value |
|---|---|
| Logs decoded | 5,356 |
| Launches emitted | **65**: V2 59, V3 2, Infinity CL 1, four.meme 3 (all suffix-unconfirmed), Flap 0, trading-enabled 0 |
| Skips | min-liquidity 10, dup 1, others 0 (no decode errors) |
| Heads | 8,127, **0 missed**, lag p50/p95 229/316 ms |
| Sinks | feed / DB / Redis 65/65 each, 0 dropped |
| Detection cost | 0.13–0.96 ms from log arrival to emitted event |
| Tracked, not launched | four.meme creates 38, Flap creates 36, trading-scan watch list 92 tokens |
| Guard | Paused entries 00:29:44 (node 11 blocks behind the reference RPC), resumed 00:34:39 |
| Trading scan | 8,125 blocks, 1 failed, 2,211 retries (WS node a few hundred ms behind its own heads) |

## Findings
- **four.meme graduation events look stale.** `TradeStop` / `LiquidityAdded` from the docs: 0 in ~12.5 h of logs. Graduations are caught by the TokenCreate set (a pool for a token we saw created) plus a vanity-suffix fallback (`…ffff` now, `…4444` still seen on Infinity CL).
- **Suffix-only guesses were noise:** the three `fourmeme-grad` events were 0.04–0.22 BNB, far below a real ~18–24 BNB graduation, and passed only because grads were gate-exempt. **Fixed:** an `-unconfirmed` launch now faces the min-liquidity gate (regression test added).
- **Flap:** its tokens end in `…7777`. 24 of the 59 V2 launches had that suffix, but none matched a Flap create seen during the run, so they stayed `v2` (Phase 4 can confirm through the portal). Flap graduations can be quoted in BTCB etc., so the quote is read from the pool and exotic quotes are skipped.
- **Infinity Bin:** no `Initialize`/`Mint` seen; decode is from the docs and synthetic tests only (`notes` flag it).
- **Phase 4 risk signals spotted:** Infinity pools with ~98.5% fee and no hooks (fee honeypot), a CL pool with `beforeSwap`/`afterSwap` hooks, V3 launches with several dev buys bundled into the liquidity tx.
- **Trading-enabled scanner:** the HTTP node lagged the WS head (`Block not found`), so blocks are read over WS with retries; failures are counted, not logged per block.
- **Port note:** 8787–8791 are taken on the NAS by other services; the API uses 8795.

## Verified
- `pnpm typecheck` (6 projects) and `pnpm test` (36/36) clean; `vite build` passes.
- API through the Vite proxy: health shows API/DB/Redis/engine, launches and stats come from MariaDB.
- Browser (desktop): feed, source filter counts, detail page, control-bar pills with live data.

## Not verified
- Phone layout in a real browser (window could not be resized in this session).
- Docker compose / images (needs `sudo` on the NAS).
- Infinity Bin decode, four.meme official graduation path, trading-enabled hits (0 in the run).
