# EarlyBird user page (`apps/user`)

A static site for users. No backend: it reads and writes `EarlyBirdExecutor` straight from the wallet.

- **Connect:** detected browser wallets (EIP-6963: MetaMask, Trust, OKX, Binance Web3), a generic injected wallet, or **WalletConnect** (a QR code on desktop, a wallet list with deep links on phones; Reown project id in `VITE_WC_PROJECT_ID`). On chain 31337 there is also a **test wallet** (an anvil default account the node signs for), so the page can be tested without an extension.
- **1. Approve USDT:** unlimited or a fixed amount. You can revoke at any time.
- **2. Set your risk:** 0.1–10 % per trade and trades a day. Risk × trades is capped at 30 %, the same rule the contract enforces. The page previews the per-trade size and the worst day.
- **3. Add gas credit:** BNB to `depositGas`, with a "≈ N more trades" preview (`amount / feePerTrade`).
- **Status:** wallet USDT, trades left, next trade size, and the reason you are not eligible, in plain words (from `nextTradeSize`).
- **Positions:** your open lot shares. **Exit** dry-runs `exitMine` for a quote and sends with a 3 % slippage floor. If the dry run fails, **Write off** (`abandon`) becomes available behind a confirm step.
- **Auto-trading switch** (`setActive`), and **Claim** for any deferred payout.
- Every write estimates gas and adds 30 % (`useSafeWrite`). An exact estimate runs out of gas on the 2300-gas reentrancy sentry.
- If a refresh fails, the page keeps the last known positions and shows a warning. It never shows "no positions" because of an RPC outage.

## Config (`apps/user/.env`, public values only)

| Key | Meaning |
|---|---|
| `VITE_CHAIN_ID` | 56 (BSC) or 31337 (anvil fork / NAS testnet) |
| `VITE_RPC_URL` | optional on 56; required on 31337 |
| `VITE_EXECUTOR_ADDRESS` | EarlyBirdExecutor |
| `VITE_DEV_ACCOUNT` | 31337 only: anvil account for the test wallet |
| `VITE_WC_PROJECT_ID` | Reown (WalletConnect) project id; empty hides WalletConnect |

`pnpm --filter @lh/user build` → `dist/` (relative `base`, so it works from any folder or from gh-pages).

## Try it on a local fork

```bash
# 1. fresh fork, reachable from the LAN (cancun: newer hardforks read a pruned system contract every block)
anvil --fork-url "$NODE_HTTP_URL" --chain-id 31337 --port 8547 --host 0.0.0.0 --hardfork cancun --silent &
# 2. deploy + warm-up + fund anvil #5 (from apps/engine); prints the VITE_* lines
PAGE_RPC=http://192.168.100.79:8547 node ../../node_modules/tsx/dist/cli.mjs scripts/user-page-dev.ts deploy
# 3. paste them into apps/user/.env.local, then
node node_modules/vite/bin/vite.js --host 0.0.0.0 --port 5180      # from apps/user
# 4. after onboarding in the page, have the operator buy for the test user
node ../../node_modules/tsx/dist/cli.mjs scripts/user-page-dev.ts buy <executor>   # from apps/engine
```

Fork limit: the upstream node keeps only about a minute of state, so anvil fails with `missing trie node` on any storage slot it hasn't fetched yet. `deploy` therefore runs a warm-up buy and sell right away. Run it within seconds of starting anvil.

## WalletConnect: Reown allowlist

Reown refuses origins that aren't on the project's allowlist. The modal then shows "Invalid App Configuration" and the console says `Origin … not found on Allowlist`. Add every origin the page is served from under **cloud.reown.com → project → Domain**. Match is exact, **port included**: `http://192.168.100.79` does not cover `http://192.168.100.79:5180`. Changes can take a minute to reach Reown's CDN, which caches the list. Check what is saved with `curl "https://api.web3modal.org/projects/v1/origins?projectId=<id>&st=appkit&sv=html-wagmi-1.7.8"`.

- `http://192.168.100.79:5180` (NAS dev server)
- `http://localhost:5180` (if you run it on the Mac)
- the production domain, once hosted (https)

For a real phone test, use a build pointed at BSC (chain 56). Phone wallets don't know the 31337 test chain.
