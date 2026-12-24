# LaunchHunter — BSC New-Token Launch Sniper (Full-Stack Build Spec)

> **Purpose of this file:** the single source of truth for this project in Claude Code. It lives at the repo root as `CLAUDE.md` — read it, then build phase by phase.
> **Clean-room build:** we studied how public sniper bots *work* (architecture, events, failure modes). We copy **no code** from any repo. Every module here is written from scratch from the design below.

> **Codename:** `LaunchHunter` (rename freely).
> **Chain:** BNB Smart Chain (BSC) mainnet first, then any EVM chain through config.
> **Default mode:** `PAPER` (simulate everything, sign nothing). `LIVE` needs an explicit env flag **and** a dashboard toggle.

---

## 0. TL;DR — What we're building

A low-latency system that:

1. **Discovers** new tradable tokens the moment liquidity appears: PancakeSwap V2 / V3 / Infinity pools, plus four.meme / launchpad *graduations* to PancakeSwap.
2. **Screens** each token in a few hundred milliseconds: honeypot simulation, buy/sell tax, owner powers, LP lock, dev history, hook risk.
3. **Executes** a buy through a custom on-chain executor contract, sent privately to the dominant BSC block builders, with an **atomic test-sell guard** so a honeypot reverts instead of filling.
4. **Manages** each position: take-profit ladder, stop-loss, trailing stop, time exit, and **emergency exit** on LP removal or a dev dump.
5. **Shows** everything on a React dashboard with Telegram alerts, a kill switch, risk caps, PnL, and replay/backtest.

---

## 1. Research summary — how existing snipers work (and their weak points)

| Pattern seen in public bots | How it works | Weakness we fix |
|---|---|---|
| **Factory-event listener** | Subscribe to the PancakeSwap V2 factory `PairCreated` and buy when it fires | A new pair often has **no liquidity yet**, or trading is disabled. Fires a block late. No V3/Infinity support. |
| **Mempool `addLiquidity` sniper** | Watch the pending txpool for router `addLiquidityETH` and front/back-run it | On today's BSC most order flow is **private** (builder RPCs), so the public mempool misses many launches. Gas-price wars don't decide ordering any more; builder tips do. |
| **Gas-war frontrunner** | Outbid with a higher gasPrice | BSC now runs **PBS with whitelisted builders**: ordering = builder value (gas + direct tip), not just gasPrice. |
| **"Safety check" via 3rd-party API only** | Call a token-scanner API, buy if it says OK | Adds 100–500 ms and is often wrong on fresh tokens. Easy to game with delayed honeypots. |
| **Buy-only bots** | Snipe and leave the exit to the human | Rugs happen within blocks. No automated exit = loss. |
| **Single hot key in a `.env`** | Private key in plain text next to the code | The most common way users get drained (and the reason so many malicious "sniper" repos exist). |
| **Hard-coded router** | Only PancakeSwap V2 router | Misses V3, Infinity, and launchpad graduations, where much of the BSC memecoin volume now happens. |

### Facts about the 2026 environment that shape the design

- **Block time ≈ 450 ms, finality ≈ 1 s** (Fermi hard fork, Jan 14 2026). The whole detect → screen → sign → send budget is **under one block**. Every network hop counts.
- **Builder concentration:** 48Club (Puissant) and BlockRazor build the large majority of BSC blocks (>90% in 2026 research), with bloXroute, NodeReal and others in the tail. → **Submit privately to several builders in parallel.**
- **Bundles:** builders accept bundles and support `noMerge` (keep bundle atomic, no reordering). Value = gas fee + direct transfer (tip) to the builder EOA.
- **Launchpads:** four.meme (and Flap, Binance Meme Rush) launch tokens on a **bonding curve** and auto-migrate liquidity to PancakeSwap at a threshold (about 18–24 BNB raised, depending on mode/version). **Graduation is a distinct, high-signal snipe event.**
- **PancakeSwap Infinity (v4-style)** is live: singleton `CLPoolManager` / `BinPoolManager` with **hooks**. A new pool = `Initialize` event on the manager. **A malicious hook can block sells.** That's a new honeypot class we must screen for.

---

## 2. Improvements we add beyond prior art

1. **Multi-source discovery:** V2 + V3 + Infinity (CL & Bin) + launchpad graduations + "trading-enabled" owner calls, all normalized into one `LaunchEvent`.
2. **Liquidity-ready gate:** the trigger is *tradable liquidity* (Mint/Sync/ModifyLiquidity with reserves ≥ threshold **and** a simulated swap succeeds), not pair creation.
3. **Local fork simulation in < 50 ms:** `eth_call` with **state overrides** (give the simulated wallet BNB) runs buy → transfer → sell inside one call against our own node. Measures exact buy/sell/transfer tax, max-tx and max-wallet. No reliance on an external API for the go/no-go decision.
4. **Atomic guarded buy (on-chain):** the executor contract buys, then (optionally) **sells a tiny slice inside the same tx** and reverts the whole thing if the sell fails or the tax exceeds a limit. A honeypot costs only gas.
5. **Parallel private submission:** the same signed tx/bundle goes to 48Club, BlockRazor, bloXroute (+ optional NodeReal/Merkle) concurrently. First inclusion wins; nonce reuse makes duplicates impossible.
6. **Backrun bundles:** when the liquidity-add tx is visible (mempool stream or builder stream), send `[liquidityTx, ourBuy]` as a `noMerge` bundle → we land in the **same block, right after liquidity**.
7. **Hook & proxy risk engine:** flags Infinity hooks with `beforeSwap`/`afterSwap` permissions that aren't on a whitelist, upgradeable proxies, and owner-only fee setters.
8. **Dev-wallet reputation:** track deployer and funding-source wallets across launches. Serial ruggers get auto-blacklisted.
9. **Auto-exit engine:** watches each position's pool every block for LP `Burn`, reserve drop, dev sells, tax changes and blacklist calls, then fires a pre-built emergency sell.
10. **Paper mode and replay:** every decision is logged with inputs, so we can replay historical launches from archived logs and tune the filters before risking money.
11. **Key isolation:** a separate signer service holds the key (encrypted keystore). The bot never sees the raw key. Hot wallet holds a capped float. Profits are swept to cold storage automatically.

---

## 3. Architecture

```
                         ┌──────────────────────────────────────────────┐
                         │                BSC network                   │
                         │  own node (WS/IPC) · mempool/builder streams │
                         └───────────────┬──────────────────────────────┘
                                         │ logs / pending txs / blocks
┌────────────────────────────────────────▼─────────────────────────────────────┐
│  apps/engine   (Node 22 + TypeScript + viem, single hot process)             │
│                                                                              │
│  ┌────────────┐   LaunchEvent   ┌────────────┐  Verdict  ┌───────────────┐   │
│  │ Discovery  │ ─────────────▶ │ Risk Engine│ ────────▶ │ Strategy/Sizing│  │
│  │ (sources)  │                 │ sim+static │           └──────┬────────┘   │
│  └────────────┘                 └────────────┘                  │ Order      │
│        ▲                                                        ▼            │
│  ┌─────┴──────┐  per-block   ┌──────────────┐   signed   ┌──────────────┐    │
│  │ Position   │ ◀─────────── │  Executor    │ ◀───────── │ Signer (IPC) │    │
│  │ Manager    │   fills      │  (submitter) │  raw tx    │ separate proc│    │
│  └─────┬──────┘              └──────┬───────┘            └──────────────┘    │
│        │ exits                      │ parallel private RPC / bundles         │
└────────┼────────────────────────────┼────────────────────────────────────────┘
         │                            ▼
         │                 48Club · BlockRazor · bloXroute · (NodeReal/Merkle)
         ▼
 Redis (hot state, pub/sub)   MariaDB (shared ClaudeOS server: history, PnL, reputation)
         │
┌────────▼─────────┐   WS/REST   ┌─────────────────────────┐   ┌──────────────┐
│ apps/api (Fastify)│ ◀────────▶ │ apps/web (React 19+Vite)│   │ apps/telegram│
└──────────────────┘             └─────────────────────────┘   └──────────────┘
```

**Key rule:** the **hot path** (discovery → risk → execute) lives in **one process** with in-memory state. Redis/MariaDB writes are **async, fire-and-forget** and never block a trade.

---

## 4. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Monorepo | pnpm workspaces + Turborepo | Shared types between engine/api/web |
| Runtime | Node.js 22 LTS, TypeScript 5 strict | Your existing stack |
| Chain lib | **viem** (hot path), ethers v6 allowed in scripts | viem is faster, typed ABIs, good WS & `stateOverride` support |
| Contracts | Solidity 0.8.2x, **Foundry** (shared ClaudeOS `chain/` workspace) + OpenZeppelin v5; BSC mainnet-fork tests | ClaudeOS standard (Foundry replaced Hardhat) |
| API | Fastify + `@fastify/websocket`, zod validation | Low overhead |
| Web | React 19 + Vite + Tailwind + shadcn/ui + Zustand + TanStack Query + Recharts | Your existing stack |
| Data | **Shared ClaudeOS MariaDB 10.11** (`192.168.100.79:3306`, db `ntls_dev`, user `ntls`; Drizzle ORM `mysql-core` + `mysql2`), Redis 7 | History + hot cache/pubsub; no project DB container |
| Alerts | Telegram Bot API (raw fetch, no heavy lib) | Matches your NAS bot pattern |
| Infra | Docker Compose; VPS for the engine, NAS for dashboard/dev/backtests | Keys and the hot path never on the home NAS |
| Optional later | Rust `engine-core` (alloy) for decode+sim if TS latency is the bottleneck | Only after measuring |

---

## 5. Repository layout

```
launchhunter/
├─ CLAUDE.md                      # this spec (source of truth, read first)
├─ package.json · pnpm-workspace.yaml · turbo.json · tsconfig.base.json
├─ .env.example
├─ docker-compose.yml             # redis, engine, api, web, telegram (DB = shared MariaDB, not a container)
├─ packages/
│  ├─ shared/                     # types (LaunchEvent, Verdict, Order, Position), zod schemas, constants
│  ├─ chain/                      # viem clients, ABIs, address book per chain, decoders
│  ├─ sim/                        # stateOverride simulator, tax calculator, quoter helpers
│  └─ db/                         # drizzle (mysql-core) schema; SQL migrations mirrored to ../../mariadb/db/ntls/
├─ contracts/
│  ├─ src/LHExecutor.sol          # guarded buy/sell executor
│  ├─ src/LHProbe.sol             # sim-only probe (deployed via stateOverride code injection, never on-chain)
│  └─ test/                       # Foundry *.t.sol: BSC mainnet-fork tests incl. honeypot fixtures
│                                 # (source of truth here; synced to $CHAIN/{src,test}/ntls/ (/volume2/BlockChain/chain) to run — /chain-test ntls)
├─ apps/
│  ├─ engine/
│  │  ├─ src/discovery/           # v2.ts v3.ts infinity.ts fourmeme.ts flap.ts tradingEnabled.ts mempool.ts
│  │  ├─ src/risk/                # simulate.ts static.ts ownership.ts lp.ts hooks.ts reputation.ts score.ts
│  │  ├─ src/strategy/            # sizing.ts rules.ts
│  │  ├─ src/execution/           # builders/{club48,blockrazor,bloxroute}.ts submit.ts nonce.ts gas.ts
│  │  ├─ src/positions/           # manager.ts exits.ts watchers.ts
│  │  ├─ src/signer-client.ts     # IPC to signer
│  │  ├─ src/guards.ts            # kill switch, caps, circuit breakers
│  │  └─ src/main.ts
│  ├─ signer/                     # isolated keystore process (unix socket), policy-checked signing
│  ├─ api/                        # Fastify REST + WS
│  ├─ web/                        # dashboard
│  ├─ telegram/                   # alerts + limited commands
│  └─ replay/                     # backtest/replay runner over archived logs
└─ docs/  (runbooks, address verification log, latency reports)
```

---

## 6. Address book & event signatures

> ⚠️ **Verify every address against the official docs and BscScan before first use** and record the check in `docs/addresses.md`. Never take addresses from random repos.

```ts
// packages/chain/src/addresses/bsc.ts  (VERIFY)
export const BSC = {
  chainId: 56,
  WBNB:            '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  USDT:            '0x55d398326f99059fF775485246999027B3197955',
  pancakeV2: {
    factory:       '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
    router:        '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  },
  pancakeV3: {
    factory:       '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    // smartRouter, quoterV2: fetch from developer.pancakeswap.finance
  },
  infinity: {
    vault: 'VERIFY', clPoolManager: 'VERIFY', binPoolManager: 'VERIFY',
  },
  launchpads: {
    fourMemeTokenManager2: 'VERIFY',   // from four.meme docs / BscScan
    flapPortal: 'VERIFY',
  },
} as const;
```

**Events to subscribe to (decode from verified ABIs):**

| Source | Event | Meaning |
|---|---|---|
| V2 factory | `PairCreated(token0, token1, pair, uint)` | Pair exists. **Not** a buy trigger on its own |
| V2 pair | `Mint(sender, amount0, amount1)` + `Sync(reserve0, reserve1)` | Liquidity added → candidate trigger |
| V3 factory | `PoolCreated(token0, token1, fee, tickSpacing, pool)` | Pool exists |
| V3 pool | `Initialize(sqrtPriceX96, tick)`, `Mint(...)` | Priced + liquid → trigger |
| Infinity CL/Bin manager | `Initialize(id, currency0, currency1, hooks, fee, parameters, …)`, `ModifyLiquidity` / `Mint` | New pool (+ **hooks address**) and liquidity |
| four.meme manager | `TokenCreate`, trade events, migration/`LiquidityAdded` | Launch on the curve / **graduation** to PancakeSwap |
| Any new token | owner tx calling `enableTrading()/openTrading()/setTradingEnabled()` (selector match) | Trading switched on, often the real launch moment |

Heuristics: four.meme tokens use vanity addresses ending in `…4444` or (since 2026) `…ffff`; Flap tokens often end in `…7777`. Use this only as a cheap pre-filter; always confirm through the manager contract (Phase 2: suffix-only matches are tagged `fourmeme-suffix-unconfirmed` and still face the min-liquidity gate).

---

## 7. Module specs

### 7.1 Discovery (`apps/engine/src/discovery`)

- Connect over **WebSocket/IPC to our own BSC node** (preferred) plus one paid low-latency RPC as fallback. Use `eth_subscribe('logs')` with topic filters per source; never poll.
- Optional `mempool.ts`: a builder/bloXroute pending-tx stream filtered on router `addLiquidity*`, the four.meme migrate selector, and `enableTrading`-style selectors. This enables same-block backruns.
- Normalize everything to:

```ts
type LaunchEvent = {
  id: string;                       // `${chainId}:${source}:${txHash}:${logIndex}`
  source: 'v2'|'v3'|'infinity-cl'|'infinity-bin'|'fourmeme-grad'|'flap-grad'|'trading-enabled'|'mempool';
  token: Address; quote: Address;   // quote = WBNB | USDT | USD1 | ...
  pool: Address | Hex;              // pair/pool address or Infinity PoolId
  hooks?: Address;
  liquidityQuote?: bigint;          // reserves in quote token
  block?: bigint; pendingTx?: Hex;  // pendingTx set when the liquidity tx isn't mined yet
  deployer?: Address; detectedAt: number; // hrtime ns
};
```

- **Dedup** by token (first liquid pool wins; other pools are tracked for the best route).
- **Quote filter:** only WBNB / USDT / USD1 (configurable). Skip exotic quotes.
- **Min liquidity gate:** e.g. ≥ 3 BNB-equivalent (configurable).

### 7.2 Risk engine (`apps/engine/src/risk`) — target ≤ 80 ms p95

Run in parallel, short-circuit on any hard fail:

1. **Simulation (`simulate.ts`), the core check:**
   - `eth_call` against the **pending/latest** state with `stateOverride`:
     - inject `LHProbe` bytecode at a random address and give it a BNB balance;
     - the probe does: buy X via the target pool → record received → transfer 1 wei-unit to a 2nd address (transfer-tax check) → sell 100% → record BNB back.
   - Outputs: `buyTaxBps`, `sellTaxBps`, `transferTaxBps`, `maxTxHit`, `maxWalletHit`, `sellReverted`, `gasBuy`, `gasSell`.
   - Run at 2 sizes (tiny and target size) to catch size-dependent traps.
   - For pending-liquidity events, simulate on top of the pending tx: use `eth_callBundle` / builder simulate endpoints where available, or apply the pending tx's effects via override.
2. **Static bytecode scan (`static.ts`):** look up function selectors for `blacklist/addBot/setBots`, `setFee/setTax/updateFees`, `mint`, `pause`, `setMaxTx`, `excludeFromFee`, owner-only `transferFrom` overrides, `selfdestruct`/`delegatecall` to mutable targets, EIP-1967 proxy slots. Verified source (BscScan API) is a bonus, not required.
3. **Ownership (`ownership.ts`):** `owner()`; renounced? Owner-controlled tax ceiling? Is the owner a contract?
4. **LP (`lp.ts`):** for V2, the share of LP tokens burned (`0x…dEaD` / zero) or held by known lockers (PinkLock etc.). For V3/Infinity, check whether the LP NFT is held by the deployer EOA (red flag) or a locker. four.meme graduations: LP is burned by the protocol, so this passes.
5. **Hooks (`hooks.ts`), Infinity only:** decode hook permission bits from `parameters`. If `beforeSwap/afterSwap/…ReturnsDelta` are set and the hook isn't on `hooks_whitelist`, **hard fail**.
6. **Holders/supply:** top-10 holder share (excluding pool/burn/locker), deployer balance share, supply concentration.
7. **Reputation (`reputation.ts`):** the deployer's and funder's past launches from DB. Any prior rug (LP pulled < N min, or sell-blocked) → hard fail; also blacklist the funder wallet.
8. **Optional external cross-check (async, non-blocking):** GoPlus / honeypot.is results stored for later scoring and analytics. **Never on the critical path.**

```ts
type Verdict = {
  eventId: string; pass: boolean; score: number;   // 0–100
  hardFails: string[]; flags: string[];
  sim: { buyTaxBps:number; sellTaxBps:number; transferTaxBps:number; sellOk:boolean; maxTxWei?:bigint };
  latencyMs: number;
};
```

**Default hard rules (configurable in DB/UI):** `sellOk=false` · `sellTaxBps>1000` · `buyTaxBps>1000` · non-whitelisted swap hook · mint function callable by a non-renounced owner · deployer flagged · LP < 80% locked/burned (V2) · liquidity < min.

### 7.3 Strategy & sizing (`apps/engine/src/strategy`)

- Per-source profiles (e.g. `fourmeme-grad` vs `v2-fresh`) with: size in BNB, max slippage, tip, TP/SL, and minimum score.
- Size = `min(profile.size, walletFloat * maxPctPerTrade, liquidity * maxPctOfPool)`.
- **Skip** when the event is more than N blocks old (stale) or the price has already moved > X% from the initial price.

### 7.4 Executor contract (`contracts/src/LHExecutor.sol`)

Owner-only, minimal, gas-optimized:

```
buyGuarded(BuyParams p) payable
  - route: V2 pair (direct pair swap, no router), V3 pool callback, or Infinity via Vault lock/unlock
  - check: tokensOut >= p.minOut
  - optional test-sell: sell p.testSellBps of the received tokens back to the pool in the same tx;
        require(success && effectiveSellTaxBps <= p.maxSellTaxBps)  else revert("HP")
  - optional: require(block.number <= p.deadlineBlock)
  - optional: pay builder tip  (payable(p.builder).transfer(p.tip))  only on success
  - tokens are held by the executor (or sent to the vault wallet)
sell(SellParams p)              -- partial or full, minOut, fee-on-transfer safe
emergencySell(token, pool)      -- max slippage, no TP logic, callable by owner OR a keeper EOA
withdraw(token|BNB, to)         -- owner only, to a fixed cold address set at deploy (immutable)
```

Requirements:
- `Ownable2Step`, `ReentrancyGuard` (or a transient-storage lock), no upgradeability, `immutable` cold wallet.
- Fee-on-transfer-safe math (measure balance deltas, never trust return values).
- **Fork tests** (Foundry, BSC fork via `chain/` — `make node-fork` / `--fork-url`) with fixtures: normal token, 99% sell-tax token, blacklist-on-buy token, max-tx token, transfer-blocked token, malicious Infinity hook. Every honeypot fixture must **revert** in `buyGuarded`.

**As built (Phase 3, after audit — see `docs/phase-3.md`):** quotes are BNB only (WBNB; native on Infinity), every buy is `msg.value`-funded, all proceeds and leftovers are paid to the owner as BNB in the same tx (the executor holds only positions), each position is locked to its first-buy route (owner and keeper alike; only the cold wallet can re-point it), `maxRoundTripBps` is checked on every route, V3/Infinity buys require a test-sell, Infinity Bin is not supported yet.

### 7.5 Submission (`apps/engine/src/execution`)

- **Pre-warm:** keep-alive HTTP/2 connections to every builder endpoint, cached chainId/nonce, pre-encoded calldata templates, pre-computed gas limits per route type.
- **Nonce manager:** a local monotonic nonce, resynced on every block and on errors.
- **Modes:**
  - `direct-private`: the signed tx goes to all builder RPCs **in parallel** (`Promise.any`).
  - `backrun-bundle`: `[pendingLiquidityTx, ourBuyTx]` with `noMerge: true`, target block = next; resubmit to next+1 at most once.
- **Pricing:** gasPrice = network min (builders on BSC accept low/zero gas from searchers) + **direct tip transfer** inside the executor (paid only if the trade succeeds). Tip is a configurable fixed amount or % of expected value.
- Record per-builder inclusion rate and latency → auto-rank builders.
- **Never** send to the public mempool in LIVE mode (it gets sandwiched or front-run).

### 7.6 Signer (`apps/signer`)

- A separate process (its own container) with access to an encrypted keystore (scrypt JSON). The passphrase comes via Docker secret / env at boot, never logged.
- Exposes a unix socket: `signTx(unsignedTx)`. It **re-validates policy** before signing:
  - `to` ∈ {LHExecutor address}; selector ∈ {buyGuarded, sell, emergencySell}; `value` ≤ per-trade cap; daily spend ≤ cap.
- The engine can't sign anything else, even if compromised.
- Hot wallet float is capped (e.g. 2–5 BNB). An auto-sweep job sends profits above the float to the cold wallet.

### 7.7 Position manager (`apps/engine/src/positions`)

- One `Position` per token. On every new block (from WS head), for each open position:
  - read reserves/price (multicall batch), mark-to-market PnL;
  - **exit rules:** TP ladder (e.g. 2x sell 50%, 4x sell 25%, trail rest 25%), SL (−35%), trailing stop, max hold time, no-volume timeout;
  - **emergency triggers:** LP `Burn` / reserve drop > 30% in one block, deployer or top holder selling > X%, tax-change event or `setFee` tx in the mempool, blacklist-function call, Infinity hook changes.
- Emergency exits use pre-signed-ready templates and the same parallel private submission.
- Re-simulate the sell before each planned exit; if the sell sim fails → flag `TRAPPED`, alert, and stop retrying blindly.

### 7.8 Guards (`apps/engine/src/guards.ts`)

- `KILL_SWITCH` (Redis key + UI button + Telegram `/kill`): stops new entries immediately; optional "flatten all".
- Caps: max BNB per trade, max open positions, max daily spend, **max daily realized loss** → auto-pause.
- Circuit breakers: 3 consecutive `TRAPPED` or reverted buys → pause; RPC/node lag > 2 blocks → pause entries.
- Token & deployer blacklist / whitelist tables.

### 7.9 API (`apps/api`)

REST (zod-validated, JWT or a Tailscale-only bind):

```
GET  /health  /metrics (Prometheus)
GET  /launches?status=&source=&from=   GET /launches/:id   (event + verdict + sim details)
GET  /positions  GET /positions/:id    POST /positions/:id/sell {pct}   POST /positions/:id/emergency
GET  /trades     GET /pnl?range=
GET  /config     PUT /config  (profiles, rules, caps)   — audited
POST /control/kill   POST /control/resume   POST /control/mode {PAPER|LIVE}  (LIVE needs 2-step confirm)
GET  /blacklist  POST /blacklist  DELETE /blacklist/:addr
GET  /builders   (inclusion rate, latency)
```

WS channels: `launches`, `verdicts`, `positions`, `trades`, `alerts`, `health`.

### 7.10 Dashboard (`apps/web`)

Pages:
1. **Live feed:** streaming launches with source badge, liquidity, score, verdict chips (tax %, LP lock, hook, owner), and the action taken / skip reason.
2. **Positions:** PnL, entry vs current price, TP/SL progress, buttons: sell 25/50/100%, emergency.
3. **Token detail:** sim breakdown, bytecode flags, holder chart, deployer history, timeline (detected → verdict → sent → included, with ms).
4. **Strategy & risk config:** profiles, hard rules, caps, blacklist/whitelist, hook whitelist.
5. **Builders & latency:** per-builder inclusion %, p50/p95 latency, end-to-end histograms.
6. **PnL & analytics:** daily PnL, win rate by source/profile, the top skip reasons that would have won or lost (from paper shadow tracking).
7. **Control bar** (always visible): mode PAPER/LIVE, kill switch, wallet float, node health/lag.

UI: Tailwind + shadcn, dark default, mobile-friendly for on-the-go checks.

### 7.11 Telegram (`apps/telegram`)

Alerts: snipe sent/filled/failed, TP/SL hits, emergency exits, `TRAPPED`, caps hit, node lag.
Commands (only from an allowlisted chat ID): `/status`, `/positions`, `/kill`, `/resume`, `/sell <token> <pct>`. **No** command can change caps or switch to LIVE.

### 7.12 Replay / backtest (`apps/replay`)

- Archive raw logs + blocks for all discovery sources (from our node) into MariaDB/Parquet.
- Replay the pipeline block-by-block at historical state (fork at block N via anvil) to evaluate filters and exit rules.
- **Shadow mode:** in PAPER (and alongside LIVE), track what *would* have happened for skipped tokens → measure filter precision/recall.

---

## 8. Data model (shared MariaDB 10.11, Drizzle mysql-core)

> MariaDB types: `numeric` → `DECIMAL(65,0)` for wei / raw token amounts (prices as `DECIMAL(38,18)`), `timestamptz` → `DATETIME(3)` stored in UTC,
> `jsonb` and `text[]` → `JSON` (with `CHECK (JSON_VALID(...))`), addresses/hashes → `BINARY(20)`/`BINARY(32)` or `CHAR(42)`/`CHAR(66)`. InnoDB, utf8mb4.
> Provision once: `cd ../../mariadb && make db-create PROJECT=ntls` → paste the `DEV_DB_*` block into `.env`.

```
launches(id pk, chain_id, source, token, quote, pool, hooks, deployer, funder,
         liquidity_quote numeric, block, tx_hash, detected_at timestamptz, raw jsonb)
verdicts(launch_id fk, pass bool, score int, hard_fails text[], flags text[],
         buy_tax_bps int, sell_tax_bps int, transfer_tax_bps int, sell_ok bool, latency_ms int, created_at)
orders(id pk, launch_id fk, mode, side, size_quote numeric, min_out numeric, tip numeric,
       builders text[], submit_mode, tx_hash, status, sent_at, included_block, inclusion_ms, error)
positions(id pk, token, pool, entry_order fk, qty numeric, cost_quote numeric, status,
          tp_plan jsonb, sl_pct numeric, opened_at, closed_at, realized_pnl numeric)
trades(id pk, position_id fk, side, qty, quote_amt, price, tx_hash, block, reason)
deployers(address pk, first_seen, launches int, rugs int, flagged bool, notes)
blacklist(address pk, kind token|deployer|funder, reason, created_at)
config(key pk, value jsonb, updated_by, updated_at)   + config_audit
builder_stats(builder, window_start, sent int, included int, p50_ms int, p95_ms int)
```

Redis keys: `lh:kill`, `lh:mode`, `lh:nonce:<addr>`, `lh:pos:<token>`, pubsub `lh:events`.

---

## 9. Configuration (`.env.example`)

```bash
MODE=PAPER                       # PAPER | LIVE (LIVE also requires dashboard confirm)
CHAIN_ID=56
NODE_WS_URL=ws://...             # own BSC node (preferred)
NODE_HTTP_URL=http://...
FALLBACK_RPC_URL=https://...
BUILDER_48CLUB_URL=...
BUILDER_BLOCKRAZOR_URL=...
BUILDER_BLOXROUTE_URL=...
BLOXROUTE_AUTH=...               # if used
EXECUTOR_ADDRESS=0x...
SIGNER_SOCKET=/run/lh/signer.sock
KEYSTORE_PATH=/secrets/hot.json  # signer container only
COLD_WALLET_ADDRESS=0x...
DEV_DB_HOST=192.168.100.79          # from `make db-create PROJECT=ntls`
DEV_DB_PORT=3306
DEV_DB_NAME=ntls_dev
DEV_DB_USER=ntls
DEV_DB_PASSWORD=...
REDIS_URL=redis://...
TELEGRAM_BOT_TOKEN=...
TELEGRAM_ALLOWED_CHAT_IDS=...
BSCSCAN_API_KEY=...              # optional, async enrichment
GOPLUS_API_KEY=...               # optional, async enrichment
# caps
MAX_BNB_PER_TRADE=0.1
MAX_OPEN_POSITIONS=5
MAX_DAILY_SPEND_BNB=1
MAX_DAILY_LOSS_BNB=0.5
HOT_WALLET_FLOAT_BNB=2
```

Rules: `.env` is git-ignored. Secrets in production go in Docker secrets. The engine container **never** mounts the keystore.

---

## 10. Latency budget (target, per launch)

| Stage | Target |
|---|---|
| Log/pending-tx arrival → decoded `LaunchEvent` | ≤ 5 ms |
| Risk engine (sim + static + checks, parallel) | ≤ 80 ms p95 |
| Strategy + calldata build | ≤ 2 ms |
| Sign via IPC | ≤ 3 ms |
| Fan-out to builders | ≤ 20–40 ms (region-dependent) |
| **Total** | **< 150 ms**, comfortably inside a 450 ms block |

Instrument every stage with `process.hrtime.bigint()` → stored on `orders` and in Prometheus histograms. Host the engine in a region/datacenter with the lowest measured RTT to the builder endpoints and your node. **Measure; don't assume.** (Your NAS in the Philippines is fine for the dashboard and replay, not for the hot path.)

---

## 11. Security checklist (non-negotiable)

- [ ] Own code only. No downloaded binaries. Every dependency pinned (`pnpm-lock.yaml`) and reviewed; `pnpm audit` in CI; no postinstall scripts allowed except on a short allowlist.
- [ ] Dedicated hot wallet used only for this bot; capped float; auto-sweep to an immutable cold address.
- [ ] Signer isolated with policy enforcement; the engine can't sign arbitrary txs.
- [ ] Executor: owner-only, non-upgradeable, withdraw only to the immutable cold wallet; fork-tested against honeypot fixtures.
- [ ] API bound to Tailscale/private network only; auth on every route; LIVE switch needs a 2-step confirm.
- [ ] Telegram: chat-ID allowlist; no config or mode changes through Telegram.
- [ ] Logs never contain keys, passphrases or full RPC auth headers.
- [ ] Daily loss cap and kill switch tested before the first LIVE trade.

---

## 12. Build phases (for Claude Code)

Work in order. Each phase ends with passing tests and a short `docs/phase-N.md` note.

**Phase 1 — Skeleton & chain plumbing**
- Monorepo, shared types, viem clients (WS + HTTP + fallback), address book with a verification log, Docker Compose (redis), shared MariaDB database provisioned (`make db-create PROJECT=ntls`), Drizzle schema + migrations.
- ✅ Done when: the engine connects, prints the new-block head with lag metrics, and the DB migrates.

**Phase 2 — Discovery**
- V2, V3, Infinity, four.meme graduation, trading-enabled sources → normalized `LaunchEvent` → Redis pub/sub + MariaDB.
- ✅ Done when: running for 1 hour on mainnet logs a launch feed, and unit tests decode recorded fixture logs for each source.

**Phase 3 — Contracts**
- `LHProbe` (sim-only) and `LHExecutor` with Foundry BSC-fork tests (edit in `contracts/`, sync to `chain/` with `/chain-test ntls`), including honeypot fixtures (write simple malicious test tokens ourselves).
- ✅ Done when: every honeypot fixture reverts in `buyGuarded`, normal tokens fill, gas is reported.

**Phase 4 — Risk engine**
- stateOverride simulation, static scan, ownership/LP/hooks/holders, reputation, scoring; p95 latency report.
- ✅ Done when: replaying ≥ 200 recorded launches gives a verdict for each, with p95 ≤ 80 ms against our node.

**Phase 5 — Paper trading end-to-end**
- Strategy, simulated execution (fill at the simulated price for the inclusion block), position manager with exits, guards, shadow tracking.
- ✅ Done when: 48h of PAPER runs produce paper PnL, exit events, and skip-reason analytics.

**Phase 6 — API, dashboard, Telegram**
- All REST/WS endpoints, the 7 dashboard pages, Telegram alerts/commands.
- ✅ Done when: everything above can be watched and controlled from the UI on mobile.

**Phase 7 — Signer & live submission (testnet → tiny mainnet)**
- Signer service with policy, nonce manager, builder clients, direct-private + backrun-bundle modes, builder stats.
- BSC testnet run first, then mainnet with `MAX_BNB_PER_TRADE` at dust level.
- ✅ Done when: inclusion rate and latency per builder are measured, and kill switch + loss cap are verified live.

**Phase 8 — Replay/backtest & tuning**
- Archive pipeline, fork replay, filter precision/recall report, profile tuning.

**Phase 9 (optional) — Performance**
- Profile the hot path; move decode/sim to Rust (alloy) only if measurements justify it; consider a dedicated node near the builders.

---

## 13. Testing strategy

- **Unit:** decoders (recorded log fixtures), tax math, scoring rules, nonce manager, policy checks in the signer.
- **Contract:** Foundry BSC fork (shared `chain/`), with honeypot fixtures + real historical tokens at fixed blocks.
- **Integration:** engine against a local fork with a scripted "launch" (deploy token → add liquidity) → expect detect → verdict → paper fill → exit.
- **Chaos:** kill the WS mid-stream, RPC lag, builder 5xx, DB down (the hot path must keep working with DB down).
- **CI:** typecheck, lint, unit, contract tests on every push; no secrets in CI.

---

## 14. Known risks & honest limits

- **Most fresh launches are scams or go to zero.** Filters cut losses but can't remove them. Positive expectancy isn't guaranteed. Paper-trade and replay before risking real funds, and only risk what you can lose entirely.
- **Competition:** professional searchers sit next to the builders, with private order flow. Expect to win only a share of the opportunities. Launchpad graduations and "trading-enabled" events with good filtering are usually more realistic than racing raw V2 pairs.
- **Delayed traps:** a token can pass every check and switch on a high tax or blacklist later. The position manager's per-block watchers and fast exits are the mitigation.
- **Contract and launchpad changes:** four.meme/Infinity contracts and ABIs can change. Keep addresses/ABIs in config with a verification log, and alert on decode failures.
- **Regulatory/tax:** automated trading may have tax and legal implications where you live. Check locally. This spec isn't financial or legal advice.

---

## 15. Instructions for Claude Code

- Read this whole file before writing code. Follow the phases in order and don't skip the tests.
- **Never copy code from external sniper-bot repositories.** Implement from this spec and the official docs (viem, PancakeSwap developer docs, BNB Chain docs, builder docs, four.meme/SDK docs for ABIs only).
- Keep the hot path allocation-light and free of async DB awaits.
- Every address and ABI must come from an official source and be logged in `docs/addresses.md`.
- Default to `MODE=PAPER`. Never write code that enables LIVE without the dashboard 2-step confirmation.
- Never print, log or commit private keys, keystore passphrases, or `.env` contents.
- When unsure about an external contract's behavior, write a fork test first.

---

### References used for this design (concepts only, no code)

- PancakeSwap developer docs: V2/V3 factories, Infinity PoolManager/hooks, Infinity SDK
- BNB Chain docs & blog: Fermi hard fork (0.45 s blocks, ~1 s finality), MEV/PBS user guide, privacy RPCs
- Builder docs: BlockRazor (bundles, `noMerge`, tip model), 48Club Puissant, bloXroute BSC bundles
- "MEV in Binance Builder" (arXiv 2602.15395): builder concentration on BSC
- four.meme / Flap SDK docs and Bitquery four.meme API docs: bonding curve, migration flow
- Public open-source sniper designs (studied for architecture and failure modes only): factory-event listeners, mempool liquidity snipers, Rust/Python liquidity snipers
- Security research on fake GitHub trading-bot repos that steal wallet keys (why section 11 exists)
