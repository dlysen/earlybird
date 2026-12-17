# Trade sizes: dashboard settings over `.env` (2026-12-08)

How much BNB each buy uses is set on **Settings → Trade size**. A change applies from the next buy, with no
rebuild or restart.

| Size | `.env` default | Used for |
|---|---|---|
| Live buy | `LIVE_SIZE_BNB` | each LIVE sniper buy (real BNB, when LIVE is armed) |
| Paper buy | `PAPER_SIZE_BNB` | each PAPER sniper buy; shadow lanes without their own size follow it |
| Scout max buy | `SCOUT_MAX_BNB` | largest manual Scout buy |
| Scout auto buy | `SCOUT_AUTOBUY_BNB` | each Scout auto-mode buy (never above the Scout max) |
| Scout max open | `SCOUT_MAX_OPEN` | Scout positions open at once, manual and auto buys (a count, 1–50; not capped by `MAX_BNB_PER_TRADE`). Lowering it closes nothing: it only stops new buys |

## How it works

- **Where the value comes from:** `.env` is the bootstrap default. A size saved on the dashboard is stored in
  the `config` table (key `trade-sizes`) and overrides that one value.
  - **Use .env** removes one saved size; **Reset all** removes every saved size.
- **Applying a change:** the API sends a `trade-sizes` command and the engine applies it to the next buy. The
  engine also loads the saved sizes at start, before discovery begins. If the engine is down, the save still
  goes to the database and is applied when it starts.
- **Who can change it:** saving needs the API token, and the engine accepts the command only from the
  dashboard, never from Telegram. Every change is written to `config_audit` (old value, new value, who).
- **Caps stay in `.env`:** `MAX_BNB_PER_TRADE`, `MAX_DAILY_SPEND_BNB` and `MAX_DAILY_LOSS_BNB` are not on the
  page. No size can be saved above `MAX_BNB_PER_TRADE`, the engine clamps to it again, and the signer enforces
  its own per-trade and daily caps.
  - To buy more than the cap allows, raise the cap in `.env` (and the signer's) and rebuild.
- **Engine log:** each change is logged as `[sizes] …`. A `*` marks a value set on the dashboard.

API: `GET /settings/trade-sizes`, `PUT /settings/trade-sizes {liveBnb?, paperBnb?, scoutMaxBnb?, scoutAutoBnb?, scoutMaxOpen?}`
(`null` = back to `.env`), `DELETE /settings/trade-sizes`.
