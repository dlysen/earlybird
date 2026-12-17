# Phase 5 — Paper trading (started 2026-12-05)

**Gate (spec §12):** 48 h of PAPER runs produce paper PnL, exit events and skip-reason analytics. **In progress**: the engine is trading on paper from 2026-12-05 ~05:00 UTC.

## Settings (owner's choices, 2026-12-05)
| Setting | Value | Env |
|---|---|---|
| Size | 0.0004 BNB per buy (raise once the strategy is proven) | `PAPER_SIZE_BNB` |
| Entry | **Safe** (renounced/no owner) and **Relaxed** (owner allowed) profiles, tracked apart | — |
| Take profit | 50% at 2x, 25% at 4x, last 25% trails 30% below its peak | `TP_LADDER`, `TRAIL_PCT` |
| Stop loss / time | −35% / 60 min | `STOP_LOSS_PCT`, `MAX_HOLD_MIN` |
| Emergency | pool BNB −30% in one block, −50% from entry, forged supply, LP removed / pool drained, sell tax rose past 10% | `EMERGENCY_*` |
| Caps | 5 open, 1 BNB/day spend, 0.5 BNB/day loss, pause after 3 TRAPPED in a row; kill switch = Redis `lh:kill` | `MAX_*`, `TRAPPED_STREAK_PAUSE` |

## How it works
- **Entry** (`strategy/rules.ts`, `strategy/trader.ts`): every launch check (0 s → 60 min) re-runs the rules. Gates: BNB-quoted V2 pool, younger than 10 min, price not past 3x launch, LP burned or locked ≥ 30 days, no mint, not upgradeable, not a known scam template. A qualifying launch is round-trip simulated; taxes ≤ 10% and round trip ≤ 25% → paper buy. Every decision is stored in `verdicts` (pass or the skip reasons).
- **Fills** (`execution/paperSim.ts`): `eth_simulateV1` on our node through the official V2 router: buy from a fresh address with a BNB override, read the tokens received, approve, sell all, read the WBNB back. Gives real buy/sell tax, gas and honeypot failures. ~140 ms.
- **Positions** (`positions/manager.ts`, `positions/exits.ts`): marked every block from reserves (value of the open tokens after the measured sell tax ÷ their cost). Decisions fill at the next block's reserves (1-block latency, so a pull in the decision block leaves us selling into an empty pool). Planned exits re-simulate the sell first; a failing sell = TRAPPED. The sell is re-simulated every minute while holding.
- **Accounting**: PnL = proceeds − cost − gas (gas from the simulated gas × live gas price).
- **Dashboard**: Positions (open + closed, live), Position detail with trades, PnL & analytics (by profile, by exit, skip reasons with how many of those launches reached 2x or rugged later).
- **Restart**: open positions resume from the DB.

## Costs to keep in mind
At 0.0004 BNB and 0.05 gwei, a full round trip costs ~3.4% (0.5% pool fees + ~0.0000116 BNB gas). A trade has to gain that just to break even; at 0.01 BNB it drops to ~0.6%.

## Verified
- Unit: exits (7), rules (4), guards (2); 58 tests total.
- `pnpm --filter @lh/engine sim-trade`: CAKE + 14 live launches, real taxes and gas.
- `pnpm --filter @lh/engine paper-smoke`: real CAKE pool, simulated buy → per-block marks → time exit → next-block sell → PnL −0.0000136 BNB (fees + gas), as expected.
- Found and fixed: block-pinned reads are rejected by the read node, marks stalled; marks now read latest and never overlap.

## Not done yet
- The 48 h run itself and its analysis.
- V3 / Infinity paper fills (V2 only), USDT-quoted launches.
- Manual sell / emergency buttons and the kill-switch button need the authenticated control routes (Phase 6). Kill switch today: `redis-cli -p 6381 SET lh:kill 1`.

## Added while the 48 h gate runs
### Shadow lanes (`strategy/trader.ts`)
Simulated trades on launches the real rules skip, with the same size, exits and tax limits, in their own position managers (no caps, max 30 open per lane, no alerts, not streamed). Stored in `positions` with profile `shadow-*`; `/positions` and `/pnl` take `lane=real|shadow|all` (default real).

| Lane | Ignores |
|---|---|
| `shadow-lp` | LP rules: dev-held, moved, partly locked, lock < 30 days, unknown |
| `shadow-open` | those + mint function, mint unknown, upgradeable, owner unknown |

Never ignored: not BNB-quoted, not V2, too old, LP removed / drained, known scam code, mintable, ran 3x, failed sell (honeypot), taxes over 10%. One simulation per evaluation serves the real book and both lanes. Config: `SHADOW_LANES`, `SHADOW_MAX_OPEN`.

### Telegram (`apps/telegram`)
- Alerts from Redis `lh:alerts` (engine, real paper book only): buys, sells, emergency exits, closes with PnL, TRAPPED, guard PAUSE / RESUME (a pause that resumes within 30 s is not sent).
- Engine DOWN / back up from the `lh:health` heartbeat; daily summary at 00:00 Asia/Manila (real + shadow, once per day via Redis `SET NX`).
- Commands from `TELEGRAM_ALLOWED_CHAT_IDS` only: /status /positions /pnl /kill /resume /help. No command changes caps, config or mode.
- The token is redacted from every log and error. Without a token the service idles; messages from other chats are ignored and their chat id is logged.
- Discovery quirk (publicnode, from 2026-12-05 04:39 UTC, 12:39 Manila): a topic-only log subscription of only our low-volume topics receives nothing; with one busy topic added it works. The engine adds V2 Swap as an ignored carrier (`LOG_CARRIER_TOPIC=true`).
- NAS quirk: Node's dual-stack connect gave IPv4 only 250 ms (no IPv6 route), so fetch failed at random. Fixed with `ipv4first` + a 2.5 s attempt timeout.

### Docker (`docker compose --profile app`)
- `infra/docker/app.Dockerfile`: one Node 22 image for engine, API and Telegram (tsx, as in dev; perms normalized after COPY; `test -f` on every entrypoint).
- `infra/docker/web.Dockerfile` + `nginx.conf`: Vite build served by nginx on `:5178`, proxying `/api` (prefix stripped) and `/ws` to the API.
- Engine, API, Telegram and web use host networking: the shared MariaDB grant is LAN-mask only (`192.168.100.%`) and bridge containers connect from the Docker subnet (`ER_HOST_NOT_PRIVILEGED`). API binds `127.0.0.1:8795`, nginx listens on `:5178`, Redis is `127.0.0.1:6381`. Engine launch archive in the named volume `feed` (no ACL'd bind mount). DB = shared MariaDB from `.env`; Redis = the compose service.
