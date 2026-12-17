# Phase 6 — API, dashboard, Telegram (in progress)

Read routes, Live feed, Token detail, Positions, PnL and Telegram alerts landed early (Phases 2–5).
This note covers the **control slice** (2026-12-05).

## Control: who can change what

| Action | Dashboard | Telegram | API |
|---|---|---|---|
| Kill switch on / off | control bar button | `/kill`, `/resume` | `POST /control/kill`, `/control/resume` |
| Sell 25 / 50 / 100 % of a real paper position | Position page | `/sell <symbol\|token> <1-100\|all>` | `POST /positions/:id/sell {pct}` |
| Emergency sell (all, next block, no re-sim) | Position page | — | `POST /positions/:id/emergency` |
| Open a position, change caps, switch to LIVE | **no** | **no** | **no route exists** |

- **Auth:** every API write needs `Authorization: Bearer <API_TOKEN>` (24+ chars, compared in
  constant time). Without `API_TOKEN` the writes answer 503. A bad token answers 401 after 400 ms.
  The dashboard keeps the token in the browser's localStorage (Settings → Control) and tests it
  with `POST /control/check` before saving. Reads are still open: the API binds to 127.0.0.1 and is
  reached only through the dashboard's nginx.
- **Audit:** every accepted write is a `config_audit` row (`control.kill`, `position.sell`,
  `position.emergency`), changed_by = `dashboard@<client ip>` (nginx passes `X-Real-IP`).
- **Command channel:** API / Telegram `PUBLISH lh:commands` an `EngineCommand` (`packages/shared/src/commands.ts`);
  the engine answers in `lh:cmd:<id>` (60 s TTL) and the sender polls for up to 5 s. PUBLISH
  returning 0 = engine not listening, reported as such.
- **Engine:** `PositionManager.manualSell` — a normal sell goes through the same re-simulation as a
  planned exit (a failing sell = TRAPPED); an emergency sells everything at the next head and wins
  over a re-sim that is still in flight. Shadow positions refuse manual sells (they are analysis).
  Exit reason `manual`; partial manual sells keep the position open.
- Manual sells raise a `manual` alert (✋) in Telegram.

## Tests
- `apps/engine/src/positions/manager.test.ts` — partial, full and emergency manual sells
- `apps/api/src/control.test.ts` — disabled without token, 401s, kill/resume, sell round trip, engine down
- `apps/telegram/src/format.test.ts` — `/sell` parsing and position matching

## Still open in Phase 6
- Strategy & risk page (profiles, rules, caps, blacklist, hook whitelist) + audited `PUT /config`
- Builders & latency page (needs Phase 7 data)
- Auth on read routes
