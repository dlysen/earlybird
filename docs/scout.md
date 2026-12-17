# Scout tokens

The sniper trades a launch's first minutes. Scout is the slow book: tokens **at least 48 h old** that keep
passing a standard, which leaves time to research the token (team, business, X account, PR) before any money
goes in. Dashboard: **Watch → Scout tokens** (`/scout`).

## Where tokens come from

- **Our launches:** PancakeSwap V2 / WBNB pairs 0–30 d old, not rugged, with ≥ 3 BNB of liquidity at the last
  launch check.
- **DexScreener (free public API):** BSC tokens from `token-profiles/latest`, `token-boosts/latest` and
  `token-boosts/top`, plus pair data from `tokens/v1/bsc/{addresses}`. Calls are spaced 1.2 s apart.
  - Every response is validated and treated as untrusted. Text is length-capped, and links must be http(s).
  - The dashboard shows only https links, opened with `noopener noreferrer`.
- **GeckoTerminal (free public API):** the busiest PancakeSwap V2 pools on BSC by 24 h volume
  (`SCOUT_GECKO_PAGES` pages of 20), keeping pools with WBNB on one side, ≤ 30 d old and with ≥ half the
  liquidity floor. DexScreener's profile and boost lists are almost all Solana (0 BSC tokens on 2026-12-07),
  so this is the main outside source; DexScreener still supplies each token's pair data and links.
  - The free tier allows only a few calls a minute: calls are spaced 10 s, and a rate limit ends that
    refresh early. `SCOUT_GECKO=false` turns it off.
- Only the **PancakeSwap V2 pair against WBNB** is used, because it is the only route the executor buys.
- The list holds at most 400 tokens. It is refreshed every `SCOUT_CHECK_MIN`.

## Scout standard v1

Each gate below must pass. A gate with missing data is **pending** (grey), not failed.

| # | Gate | Passes when (defaults) | Keys |
|---|---|---|---|
| 1 | Age | at least 48 h since the pair was created, at most 30 d | `SCOUT_MIN_AGE_H`, `SCOUT_MAX_AGE_D` |
| 2 | Pool alive | LP not removed or drained; liquidity ≥ $10k (was $20k until 2026-12-08) and ≥ 50% of its peak while scouted | `SCOUT_MIN_LIQ_USD`, `SCOUT_MIN_LIQ_OF_PEAK` |
| 3 | LP safe | ≥ 80% of the LP burned, or locked with ≥ 30 d left on the lock | `SCOUT_MIN_LP_SAFE_BPS`, `SCOUT_MIN_LOCK_DAYS` |
| 4 | Contract | not upgradeable; no owner mint; owner renounced, or still owned but with no blacklist / pause / fee / mint powers in the bytecode | – |
| 5 | Sellable | round-trip sim at 0.01 BNB sells; buy and sell tax each ≤ 5%; a transfer works with tax ≤ 5%; a larger sell (`RISK_BIG_BNB`) works; **when LIVE is configured, our executor's exact guarded buy (same-tx test-sell) simulates from the hot wallet** (shows its gas) | `SCOUT_MAX_TAX_BPS` |
| 6 | Holders | ≥ 150 holders (Settings → Trade size, else `.env`; was 300 until 2026-12-08); top 10 hold ≤ 35%, not counting the pool, burn or locker; creator, LP adder and funder hold ≤ 5% | `SCOUT_MIN_HOLDERS`, `SCOUT_MAX_TOP10_BPS`, `SCOUT_MAX_INSIDER_BPS` |
| 7 | Still trading | 24 h volume ≥ $10k; ≥ 100 trades; buys ≥ 40% of trades; price not more than 85% below its high | `SCOUT_MIN_VOL24_USD`, `SCOUT_MIN_TXNS24`, `SCOUT_MIN_BUY_SHARE`, `SCOUT_MAX_DRAWDOWN` |
| 8 | Clean history | no red-flag hit (suffix, code, launcher, creator / LP adder / funder wallet, unverified source); not a known scam bytecode | red-flag settings |
| 9 | Public face | a website or an X account is listed; a listed website answers over https (if it doesn't, an X account is enough). **Never a fail:** with no face yet the token stays `watching` (search by hand); a found face adds to the score. A link saved with **Face found** passes it | – |

**Holders** come from Transfer logs, read incrementally:
- The token is indexed once, starting just before the pair was created.
- Each re-check reads only the new blocks.
- The running balances are kept in Redis (`lh:scout:holders:<token>`).
- The book is marked partial when the first mint happened before the indexed window.

**Statuses:**
- `watching`: younger than 48 h, or a gate is still pending, including no website / X found yet (many real
  tokens get their socials late, often after the price has run, so this keeps them on the list).
- `passing`: every gate is green.
- `failed`: shows the first gate that failed and why.
- `removed`: failed `SCOUT_REMOVE_AFTER` checks in a row (3). A removed token comes back if it passes again,
  **except after a rug**, which is final.

**Face found:** when a token lists no website or X, its page shows a **Public face** card.
- Paste the https link you found (website, X or Telegram) and an optional note.
- The face check passes at the next check (the save queues a re-check), so a token that passes every other
  gate turns `passing` and Buy unlocks. Every other gate still applies.
- Stored in `scout_tokens.face_manual` (migration 014), audited as `scout.face`. **Clear** removes it.

**Re-checks:** each candidate every `SCOUT_CHECK_MIN` (30 min), passing tokens every `SCOUT_PASSING_CHECK_MIN`
(15 min). The **Re-check** button on a token moves its check forward to the engine's next tick.

**Score (0–100)** is shown on the page and is not a gate. Points come from:
- each gate passed;
- verified source;
- Telegram, website and X links;
- a DexScreener profile or boost;
- long LP lock or burn;
- holder growth and volume trend;
- the research rating (`legit` +10, `avoid` −30).

## Buy timing: the 4h candle (2026-12-08)

A passing token is not bought until its 4-hour candle is bullish (close above open). This is not a gate:
the token stays **passing**, and a **4h candle** chip appears after the gates (green, red, or grey when
GeckoTerminal had no data).

- **Source:** GeckoTerminal pool OHLCV, `/pools/{pool}/ohlcv/hour?aggregate=4`, priced in the token.
  Windows are UTC-aligned: 00, 04, 08, 12, 16, 20. Read only for passing tokens, at most once per pool
  per window (closed mode) or every 10 min (current mode).
- **`SCOUT_CANDLE_4H`:**
  - `closed` (default): the last finished 4h candle. It changes at most every 4 h, so a token can wait
    up to 4 h after turning green.
  - `current`: the forming candle. Reacts sooner, but flips with every swing.
  - `off`: no timing check.
- **No candle** for the window (no trades), a flat candle, or a fetch error all count as not bullish.
- **Auto mode:** the buy waits, without using up the token's one auto-buy. Every passing check (15 min)
  looks again, and the buy goes as soon as the candle is green. The buyer checks again at the moment of
  the buy.
- **Manual buy:** allowed on a red candle (your call). The Buy card warns, and the log line is tagged
  "4h candle not green".

**4h trend row (token page):** under the gates, the last 24 h as six 4h candles, oldest to newest. The
forming candle is last, with a dashed outline. It shows for every status, so you can judge a watching or
failed token's trend before a hunch buy. Data comes from `GET /scout/:token/trend` (the API reads
GeckoTerminal, cached 5 min per pool). The summary line gives the last closed candle, the forming one,
and how many closed candles were green.

## Research (Claude)

**Research** on a token page calls the Claude API from the api service:
- Model `SCOUT_RESEARCH_MODEL` (default `claude-sonnet-5-5`), with the server-side web search tool.
- It looks at the team or business, the X account (its age compared with the token, follower quality, renames),
  PR and partnerships, and scam reports.

**Output:**
- A rating (`legit` / `unclear` / `avoid`), a summary, a markdown report and sources.
- Saved to `scout_research` with its cost.

**Limits:**
- One report per token per 24 h unless run again by hand.
- `SCOUT_RESEARCH_PER_DAY` (20) reports per day in total.
- Needs `ANTHROPIC_API_KEY` in `.env`. Without it the button is disabled.

**Safety:** web text is untrusted. The prompt says so; the report is shown as plain text, never HTML; nothing in
it changes what the engine does except the rating.

## Buying and selling

There is one switch, the **Scout mode**, at the top of the Scout page. It is stored in Redis at
`lh:scout:mode`. When the key is missing, the mode is `manual`.

**Manual mode (default):**
- **Buy:** the **Buy** button under a token's name on the Scout list (it opens the buy steps under the row),
  or the Buy card on the token page. The flow is:
  1. Enter an amount (≤ `SCOUT_MAX_BNB`, and also ≤ `MAX_BNB_PER_TRADE`).
  2. Get a one-time code.
  3. Type the code and `BUY`.
- **Buying on a hunch:** a manual buy may be a passing, watching or failed token (the owner's call). The
  confirm step says it is a hunch and why the token is not passing. A **removed** or **rugged** token can't be
  bought. The sell sim, the tax limit, the caps and the kill switch still apply to every buy.
- **Sell:** sell 25 / 50 / 100% and the emergency button on the position, plus your own **sell orders**
  (below).

**Auto mode** (needs the 2-step confirm: a code, then typing `AUTO`):
- **Buy:** `SCOUT_AUTOBUY_BNB` the first time a token passes. Only one auto-buy per token, ever.
  - Fewer than `SCOUT_MAX_OPEN` Scout positions must be open.
  - With `SCOUT_AUTOBUY_NEED_RESEARCH=true` a `legit` rating is also required. The api then runs research
    for newly passing tokens, within the daily cap.
- **Sell:** the TP ladder (`SCOUT_TP_LADDER`: 2x sell 50%, 4x sell 25%), the trail (`SCOUT_TRAIL_PCT` 30%) and
  the stop-loss (`SCOUT_SL_PCT` 40%). It also sells all after `SCOUT_EXIT_ON_FAIL` (2) failed checks in a row.
- Turning auto off takes effect at once.

**Every buy, manual or auto, has to clear these:**
- The engine re-checks the token right before it buys.
- The kill switch, the daily spend and loss guards, and the trapped streak all apply.
- The size must clear the caps above, and the sim must sell within the tax limit.
- PAPER unless LIVE is armed. A LIVE buy uses the guarded executor buy with a test-sell.
- The buy command (`scout-buy`) is accepted only from the dashboard, never from Telegram.

**Sell orders (per position):** the **Sell orders** card on a Scout position. Each order sells a share (1–100%)
of what is still open, once, when its condition holds:
- **after a time:** a duration from now (minutes, hours or days);
- **at a % gain:** the position is up that much (after the sell tax); a negative number is a stop (−30 = sell
  at −30%);
- **at a price:** the pool price of one token in USD is at or above / at or below a level (pool BNB per token ×
  the BNB price; needs the token decimals, read at the buy).

Orders are checked every block in both exit modes, after the emergency exits and before the auto rules. At
most 10 active per position. Saved in `positions.tp_plan` (with the decimals and the last price), so they
survive a restart. Every add and cancel is audited. Auto-mode buys get no orders by default; add them on the
position.

**Trapped (can't sell), Scout rules (2026-12-07):**
- The sell is re-simulated about every 5 s. One failed sim does not trap a Scout position: it takes
  `SCOUT_TRAP_AFTER_FAILS` (3) failures **in a row**, each re-checked fresh. A good sim resets the count.
  - Why: on 2026-12-07 three Scout positions were trapped and then sold by ONE failed sim
    (`TRANSFER_FROM_FAILED`) between hundreds of good ones.
- If a sell order fires and its pre-sell check fails but is not yet confirmed, nothing is sold and the order
  goes back to active for the next block.
- When recovery finds a trapped Scout position sells again, it **reopens** it: you keep it, with its exit mode
  and sell orders. (LIVE-feed positions are still sold 100% on recovery.)

**A buy opens a normal position** (profile `scout`):
- It shows on Positions as **Scout (manual)** or **Scout (auto)**. The Positions page has **All / Live feed /
  Scout** tabs: Live feed = the sniper's positions, Scout = these.
- Its exit mode is fixed when it opens. Switching the Scout mode later doesn't change positions already open.
- The **Exit mode** card on the position switches that one position, and the change is audited.
- **Emergency exits always run, in both modes:**
  - LP removed or drained;
  - a sharp reserve drop in one block;
  - the pool's BNB `SCOUT_EMERGENCY_FROM_ENTRY_PCT` (70%) below entry;
  - the token rugging.
- Scout positions have no max-hold time.

## Data

| Table | Holds |
|---|---|
| `scout_tokens` | one row per token (`source`: ours / dexscreener / geckoterminal, migration 013): status, gates (JSON), links, `face_manual` (migration 014), market numbers, score, timestamps |
| `scout_checks` | one row per check: liquidity, volume, price, holders, top-10 share (the trend lines) |
| `scout_research` | Claude reports: rating, summary, report, sources, cost, who asked |
| `positions` | `exit_mode` and `entry_trigger` (migration 012); `tp_plan` holds the sell orders |

## API

| Route | |
|---|---|
| `GET /scout?status=` | list, with counts per status, latest research rating, open position |
| `GET /scout/meta` | mode, caps, research budget |
| `GET /scout/:token` | token, 14 d of checks, last 5 reports, Scout positions |
| `POST /scout/:token/recheck` | re-check at the next tick |
| `POST /scout/:token/research {force?}` | Claude report |
| `POST /scout/:token/face {url, note?}` | Face found: an https link found by hand passes the face gate |
| `DELETE /scout/:token/face` | clear it |
| `POST /scout/:token/buy {bnb}` | step 1 of a manual buy → one-time code |
| `POST /scout/mode {mode}` | manual at once; auto → one-time code |
| `POST /scout/confirm {code, phrase}` | step 2 (`BUY` / `AUTO`); one try per code, 2 min, same requester |
| `POST /positions/:id/exit-mode {mode}` | switch one Scout position's exits |
| `POST /positions/:id/sell-orders {kind, sellPct, afterMin \| gainPct \| priceUsd + dir}` | add a sell order (`time` / `gain` / `price`) |
| `DELETE /positions/:id/sell-orders/:orderId` | cancel it |

All writes need `API_TOKEN` and are written to `config_audit`. The WS forwards `lh:scout` as `{type: 'scout'}`.

## Tuning

- Start in manual mode and paper.
- Spot-check a few passing and failed tokens by hand on DexScreener and BscScan.
- Loosen or tighten one key at a time.
- The engine logs `[scout] mode= tracked= passing= watching= failed= removed=` with its summary.

## LIVE gas and the exact-buy pre-flight (2026-12-08)

Scout LIVE buys of 灵羊 (`0x1448…497f`) kept reverting: the guarded buy + test-sell needs ~657k gas and the
executor tx was sent with the fixed `LIVE_GAS_BUY` 450k, so it ran out of gas (and spent it). Sells of that
token need ~365k against the fixed 300k. The router round-trip sim passed because it measures the token, not
our executor's gas limit.

- **Sellable gate:** with LIVE configured, each check also simulates our executor's exact `buyGuarded`
  (eth_simulateV1 from the hot wallet, balance by override, nothing sent). A revert fails the gate with the
  reason; a pass shows the gas used.
- **Scout LIVE buy:** the same simulation runs just before sending. A revert refuses the buy with
  "not sent (no gas spent)"; a pass sends with gasUsed × 1.3 + 50k.
- **Sniper LIVE buys:** limit = (router sim buy + sell gas) × 1.3 + 80k (no extra round trip on the hot path).
- **All LIVE sells:** gas estimated on the exact call (≤ 1.5 s) × 1.3 + 50k.
- `LIVE_GAS_BUY` / `LIVE_GAS_SELL` are now floors; nothing goes above 1.5M (the signer's `SIGNER_MAX_GAS`).

## Separate LIVE switches: live feed and Scout (2026-12-08)

The live feed (sniper real book) and Scout each have their own Paper ⇄ LIVE switch, armed with the same
2-step confirm (one-time code + `GO LIVE`). Redis keys: `lh:live` (live feed, the original key, so an arm made
before the split stays a live-feed arm) and `lh:live:scout`. `MODE=PAPER` in `.env` keeps both on paper;
`MODE=LIVE` lets each be switched on its own. The switches sit on Live feed (live feed), Scout (Scout),
Positions (both) and Settings → Live trading (both). Pause (kill switch) still stops every book. Open LIVE
positions keep their exits whatever their book's switch says.

## Holder data from GeckoTerminal (2026-12-08)

The public RPC (`ORIGIN_RPC_URL`, publicnode) keeps logs for only ~10-20k blocks (2-3 h) and answers an empty
list, not an error, for anything older. Scout tokens are 48 h+, so our Transfer-log index never saw their
history: 灵羊 showed 9,134 holders where GeckoTerminal counts 36,318. Worse, the index's start is estimated
from the pool age at 450 ms/block (real ≈ 451.4 ms), drifted ~12 blocks earlier each check, and that reset
the index every time, leaving the gate on "indexing" (pending) for good.

- **Holders gate source:** GeckoTerminal token info (`holders.count`, `top_10` %), read at most once per token
  per 3 h. Its top-10 includes the pool and burn wallets, so their on-chain share is subtracted
  (灵羊: 32.0% − pool 10.3% − dead 15% = 6.7%). Insiders = GT's developer holding when known. Shown as "· GT".
  When GT has a count but no breakdown yet (it answers `top_10 0.0 / rest 100.0`), GoPlus fills it in (below).
- **GoPlus top holders** (`SCOUT_GOPLUS`, free, no key, cached 3 h per token): its top-10 list without the pool,
  burn, locked addresses (LP lockers), DEX-tagged contracts and the token itself; when that leaves fewer than 10,
  each missing place counts at the smallest share listed (an upper bound). Insiders = the creator's share, and the
  owner's unless the owner is a burn address (GoPlus then reports the burn's balance as the owner's). Shown as
  "· GT+GoPlus" (GT count, GoPlus top-10) or "· GoPlus" (GT had nothing). 2026-12-08: bibi 11.7%, AI 2.5%,
  灵羊 8.0% (GT method 6.7%).
- **Grey "top10 unknown" / "indexing"** only when neither source has data: the 35% top-10 limit is never skipped.
- **Fallback:** our log index, only when it saw the whole history (not `partial`), and a saved index is kept
  when the start estimate drifts (tolerance = the 1-day margin).
