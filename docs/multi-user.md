# EarlyBird — multi-user executor (2026-12-17)

EarlyBird is a clone of ntls (LaunchHunter) with a different wallet model. ntls had one hot wallet
that funded every buy and a cold wallet for profits. EarlyBird trades **for many users at once**.
Each user keeps their USDT in their own wallet and only approves the contract.

## Roles

| Role | Who | Can |
|---|---|---|
| User | anyone | approve USDT, `configure(riskBps, maxTradesPerDay)`, send BNB (gas credit), `setActive`, `exitMine` / `exitMineVia` / `abandon` / `claim` for their own share |
| Operator (executor wallet) | hot wallet, key in the signer container | `buyFor`, `sellLot`, `refundGas`. Receives every gas deposit and pays every tx's gas |
| Keeper | optional emergency EOA | `sellLot` (emergency exits) |
| Owner | cold wallet / multisig, never the operator | `proposeRoles`→`applyRoles` (48 h delay), `revokeKeeper` (instant), `setFeePerTrade` (≤ immutable cap), `setPaused` (buys only, instant), `proposeLotPool`→`applyLotPool` (48 h delay) |

Nobody can withdraw users' USDT, positions or proceeds. There is no withdraw function.

## User flow

1. `USDT.approve(executor, amount)`. Only USDT can ever be pulled.
2. `configure(riskBps, maxTradesPerDay)`. Risk is 10–1000 bps (0.1 %–10 %) of wallet USDT per trade. The trade cap is 1–50 trades per 24 h, and is required. Risk × trade cap may not exceed 3000 bps (30 % of the wallet a day): for example 1 % × 30, 2 % × 15 or 10 % × 3.
3. Send BNB to the contract. A plain transfer works. It is credited to the user as gas credit and forwarded at once to the operator.
4. Keep more than 10 USDT in the wallet. A pull never takes the wallet below 10 USDT.

Example from the brief: 100 USDT in the wallet and risk 1 % means each trade pulls 1 USDT. The bot buys with it and sells for profit or at the stop loss. The USDT comes back to the user's wallet in the same transaction as the sell.

## How many trades can the bot run for a user?

`tradesLeft(user) = gasCredit / feePerTrade`. One trade is one buy plus all of its exits (TP ladder, stop, emergency). The fee is charged once, at the buy, and only if the buy fills. A reverted buy (honeypot, price moved) costs the user nothing.

Gas measured on the BSC fork:

| Call | Gas |
|---|---|
| `buyFor`, V2, 3 users (USDT→WBNB→token + test-sell + refund) | 717k |
| `buyFor`, V2, 10 users | 1.21M |
| `buyFor`, V2, 40 users | 3.31M (~75k per extra user) |
| `sellLot`, V2, 10 / 40 users | 216k / 455k |

In a 40-user lot one round trip costs about 83k gas per user for the buy, plus about 11k for each sell. A buy followed by three ladder sells comes to about 120k gas per user. At 0.1 gwei that is about 0.000012 BNB. Assumption: set `feePerTrade` around 0.00005 BNB, a 4× margin for gas spikes and small lots, and check it against live gas before launch. With that fee, 0.01 BNB of credit buys 200 trades. The fee can never exceed the immutable `MAX_FEE_PER_TRADE` set at deploy.

## Trade flow (engine)

1. `UserBook` reads every `AccountSet` emitter from `EB_DEPLOY_BLOCK` onward. Every `EB_USERS_REFRESH_SEC` it reads `nextTradeSize(user)`: the USDT the contract would pull now, or the skip reason (`inactive`, `no-gas-credit`, `low-balance`, `allowance`, `daily-cap`, `too-soon`).
2. On a launch that passes the filters, the trader runs its round-trip sim at the BNB equivalent of the eligible users' total. `planLots` then splits the users into lots. Each lot is sorted ascending, holds at most `EB_LOT_MAX_USERS` users and `EB_LOT_MAX_USDT`, and there are at most `EB_MAX_LOTS_PER_LAUNCH` lots. The starting user rotates every launch, so no one is always first or always left out.
3. One `buyFor` is sent per lot through the signer and the private builders. The sim's tokens-per-BNB becomes `minTokensPerUsdt` at the USDT/WBNB pair price, minus slippage.
4. The position manager still sees one position per token. A sell of N tokens becomes `sellLot(lot, bps)` on each open lot of that token. The BNB `minOut` is converted to a USDT floor. Open lots are rebuilt from the chain after a restart (`recover()`).

The hot wallet now pays only gas and the optional builder tip. The `funds()` gate checks two things: at least one user is eligible, and the operator can cover the lot gas plus `LIVE_MIN_RESERVE_BNB`.

## Contract guarantees (EarlyBirdExecutor.sol)

- **Per user:** each trade pulls at most riskBps × balance and never takes the wallet below the floor. There is at most one buy every 30 s, and at most `maxTradesPerDay` in a rolling 24 h window. The window is anchored at the first buy, so the worst case is 2× the cap across a window boundary.
- **Every buy:** test-sells a slice in the same tx. Tax and round-trip caps sit under immutable ceilings (25 % and 30 %). `minTokensPerUsdt` must be above 0. A honeypot reverts the whole buy, so nobody pays and no fee is charged.
- **Pooled positions:** shares per token with virtual shares (1e6), minted on the real balance change. The share maths uses `mulDiv`, so tokens with absurd supplies (tested at 1e46 raw) still sell. Re-buys of taxed tokens stay fair, and donation or inflation tricks don't work.
- **Payouts:** pro rata in USDT in the same tx. If one transfer fails, that user's amount is saved for `claim()` and the other users' exits still go through.
- **Route lock:** a lot sells on its buy pool. The owner can re-point it only after 48 h, and only to a CREATE2-checked V2/V3 pool. A queued re-point can be cancelled. Ownership can never move to the operator. A user can always leave via `exitMineVia` on any authenticated V2 pair.
- **Between calls:** the contract holds no USDT, WBNB or BNB, except claimables.

**Residual trust (tell users this):** the operator chooses which token to buy, and the price floor on planned exits. A compromised operator could pick bad tokens, but only within each user's own risk × trade-cap limits. It could also sell open positions at a poor price (audit M-1). The owner can pause new buys at once and replace the operator after 48 h. Gas credit is a ledger: the BNB sits with the operator, so refunds depend on the operator.

## User page

`apps/user` is a static wallet page: connect, approve, risk, gas credit, status, positions, exit, pause and claim. See `apps/user/README.md`.

## End-to-end check

`apps/engine/scripts/multiuser-smoke.ts` runs on an anvil BSC fork. It deploys the executor, onboards 3 users (1 %, 2 % and 10 % risk), and runs UserBook → LiveExecutor → SignerServer through an `eth_simulateV1` pre-flight, one `buyFor` for all 3 users, a 50 % sell and the rest. It asserts each user's payment and that the executor ends empty. Start anvil right before the run: the upstream node keeps only about a minute of state, so an older fork dies with `missing trie node`.

```bash
anvil --fork-url "$NODE_HTTP_URL" --chain-id 31337 --port 8547 --silent &
SMOKE_RPC=http://127.0.0.1:8547 node ../../node_modules/tsx/dist/cli.mjs scripts/multiuser-smoke.ts   # from apps/engine
```

## Config (.env)

| Key | Default | Meaning |
|---|---|---|
| `EXECUTOR_ADDRESS` | | EarlyBirdExecutor |
| `HOT_WALLET_ADDRESS` | | the operator (must equal `operator()`, must not be `owner()`) |
| `EB_DEPLOY_BLOCK` | 0 | start of the user index |
| `EB_LOT_MAX_USERS` | 20 | users per `buyFor` (keep it ≤ ~60, the signer's `SIGNER_MAX_USERS`) |
| `EB_LOT_MAX_USDT` | 2000 | USDT per lot (keeps the buy small next to a fresh pool) |
| `EB_MAX_LOTS_PER_LAUNCH` | 1 | lots per launch |
| `EB_GAS_PER_USER` | 110000 | gas added per user to a `buyFor` limit |
| `EB_USERS_REFRESH_SEC` | 5 | user-book refresh |
| `SIGNER_MAX_USERS` / `SIGNER_MAX_TIP_BNB` / `SIGNER_MAX_REFUND_BNB` / `SIGNER_MAX_DAILY_VALUE_BNB` / `SIGNER_MAX_GAS` | 60 / 0.0005 / 0.05 / 0.1 / 8M | signer policy |

Deploy: `contracts/script/DeployEarlyBird.s.sol`, with env `EB_OWNER`, `EB_OPERATOR`, `EB_KEEPER`, `EB_MIN_WALLET_USDT`, `EB_MAX_FEE_PER_TRADE`, `EB_FEE_PER_TRADE` and `EB_ADMIN_DELAY`.

## Not done yet

- User page: WalletConnect (mobile wallets outside their in-app browser) needs a Reown project id. A trade history (Joined / Paid events). Hosting, and a mainnet build once the executor is deployed.

- A Users page on the dashboard (`LiveStatus.users` already carries the book summary) and per-user PnL from `Joined` / `Paid` events.
- A watcher on `RolesProposed` / `LotPoolProposed` that pauses buys, alerts and sells affected lots before the ETA (re-audit N-4). The timelock only protects users if someone watches it.
- A real per-buy price floor in the signer policy. Today `minTokensPerUsdt` only has to be above 0 (re-audit N-2; each loss stays inside one trade's risk).
- Guards (`MAX_DAILY_SPEND_BNB`, `MAX_BNB_PER_TRADE`) still count the aggregate BNB equivalent of all users' buys. Raise them to match the user base, or rework them per user.
