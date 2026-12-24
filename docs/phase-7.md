# Phase 7 — Signer & live submission (in progress)

Built on 2026-12-05 while the Phase 5 paper run continues. **Nothing here is connected to the paper
trader yet: the engine still cannot sign or send a mainnet transaction.**

## What exists

| Piece | File | What it does |
|---|---|---|
| Executor ABI | `packages/chain/src/abi/lhExecutor.ts` | `buyGuarded` / `sell` / `emergencySell` / `withdraw` + events; selectors pinned to the compiled artifact by a test |
| Deploy script | `contracts/script/DeployLHExecutor.s.sol` (synced to `chain/script/ntls/`) | BSC constants from `docs/addresses.md`; env `LH_OWNER`, `LH_COLD`, `LH_KEEPER`; refuses non-BSC chains and owner/cold with code |
| Signer service | `apps/signer` | Decrypts a v3 keystore (`cast wallet import` format), serves a unix socket, signs only what the policy allows |
| Signer client | `apps/engine/src/execution/signerClient.ts` | Socket client; a policy refusal is a `SignerRefused` error with the reason |
| Nonce manager | `apps/engine/src/execution/nonce.ts` | Local monotonic nonce, release on failure before broadcast, resync from chain |
| Submitter | `apps/engine/src/execution/submit.ts` | `direct-private`: the signed tx to every builder URL in parallel, first acceptance wins; receipt watch; per-builder accept %, first %, p50/p95 |
| Live executor | `apps/engine/src/execution/live.ts` | Builds `buyGuarded` (minOut from the paper sim, test-sell, tax caps, deadline, optional tip) and `sell`/`emergencySell`, signs, submits, decodes `Bought`/`Sold` |
| Smoke test | `apps/engine/scripts/live-smoke.ts` | The whole path on a BSC fork or testnet; refuses chain 56 |

## Signer policy (apps/signer/src/policy.ts)
Every tx is re-checked by the signer, assuming the engine may be compromised. Allowed only:
1. `buyGuarded` on `EXECUTOR_ADDRESS`: value = amountIn + tip, ≤ `MAX_BNB_PER_TRADE`; running total ≤
   `MAX_DAILY_SPEND_BNB` per UTC day (persisted; an unreadable record fails closed); test-sell on;
   buy/sell tax and round-trip caps within the signer's own limits; deadline block and minOut set;
   tip ≤ `SIGNER_MAX_TIP_BNB`.
2. `sell` / `emergencySell` with value 0. 3. `withdraw` (the contract only pays the cold wallet).
4. A plain BNB transfer to `COLD_WALLET_ADDRESS` (profit sweep).

Always: fixed chain id, legacy or EIP-1559 only (no EIP-7702 authorization lists, no blobs), gas
limit and gas price caps, 30 signatures/minute, one signature at a time. No message signing at all.

## Verified
- 114 unit tests (keystore incl. the Web3 Secret Storage pbkdf2 vector, 27 policy cases, socket
  server, nonce, ABI selectors).
- A throwaway keystore made by `cast wallet new` decrypts to the right address.
- **End to end on a private BSC fork** (`anvil --fork-url <our node> --chain-id 31337`): deployed
  LHExecutor owned by a throwaway hot wallet → signer → submitter → buy 0.01 BNB of CAKE
  (`Bought`: 0% buy/sell tax, round trip 0.49%, matching the paper sim; included in ~330 ms) →
  sell all (`Sold`, executor back to 0 CAKE) → a 5 BNB buy refused by the signer
  ("above the per-trade cap") before anything was sent. Fork, keys and signer removed afterwards.
- Found on the fork: anvil's public test account #1 carries an EIP-7702 delegation on BSC mainnet,
  so the deploy script's "owner and cold must be EOAs" check matters.

## Docker (compose profile `live`)
- `infra/docker/signer.Dockerfile`: own minimal image; `network_mode: none`, read-only root,
  runs as `node`, only its own env vars (no `env_file`).
- Keystore + passphrase are compose secrets read from `NTLS_SECRETS_DIR` (default
  `/volume2/ntls-secrets`), **outside** the SMB share. One-time setup by the owner:
  ```bash
  sudo install -d -o 1000 -g 1000 -m 700 /volume2/ntls-secrets
  # put the keystore (from `cast wallet import`, ~/.foundry/keystores/<name>) and a file holding its passphrase there:
  sudo install -o 1000 -g 1000 -m 600 <keystore file> /volume2/ntls-secrets/hot-keystore.json
  sudo install -o 1000 -g 1000 -m 600 <passphrase file> /volume2/ntls-secrets/hot-keystore.pass
  ```
- The engine mounts the `signer-sock` volume at `/run/lh`.

## LIVE wiring (how a live trade happens)
Live only when ALL hold (`packages/shared/src/live.ts`):
1. `MODE=LIVE` in the engine env (restart to change);
2. boot checks pass (`apps/engine/src/execution/liveGate.ts`, retried every 60 s): node on `CHAIN_ID`,
   signer reachable and holding `HOT_WALLET_ADDRESS`, `EXECUTOR_ADDRESS` owned by it with `COLD_WALLET_ADDRESS`,
   `LIVE_SIZE_BNB` <= `MAX_BNB_PER_TRADE`, at least one builder endpoint;
3. armed from the dashboard (Settings → LIVE trading): step 1 issues a 6-character code (120 s, one try),
   step 2 needs that code plus the exact phrase `GO LIVE`; both steps API_TOKEN-protected and audited;
4. guards allow entries (kill switch, caps, loss limit, node lag).

- **Entries:** the trader runs the same rules and sim at `LIVE_SIZE_BNB`; when armed it calls
  `LiveExecutor.buy` (minOut = sim tokens × (1 − `LIVE_SLIPPAGE_BPS`), atomic test-sell). A failed live buy
  refunds the daily-spend cap, alerts, and is final for that launch (`live-<stage>` skip reason).
- **Exits:** a LIVE position's TP/SL/trail/emergency/manual sells go through the signer
  (`minOut` = expected × (1 − `LIVE_SELL_SLIPPAGE_BPS`); emergency = any price). Real proceeds from `Sold`
  are booked with the tx hash. 3 failed attempts → `TRAPPED` + alert.
- **Gas reserve:** a live buy needs hot balance ≥ size + tip + max gas + `LIVE_MIN_RESERVE_BNB` (0.002),
  counting buys still in flight; otherwise it is skipped (`live-low-balance`, alert at most every 30 min).
  The balance is re-read after every live buy/sell and every 60 s.
- **Disarm / kill switch** stop new live entries only; exits of open live positions keep working.
- With MODE=LIVE but not armed/ready, the bot keeps paper-trading as before.
- Telegram can never arm; it can only `/kill` and `/sell`.

## Still to do in Phase 7
1. **Builder endpoints:** done (docs/addresses.md "Builder endpoints"): 48Club `rpc.48.club` and BlockRazor
   `fullprivacy` need no key; bloXroute needs a paid Cloud-API auth; each endpoint gets its documented method.
   Still open: bundles (`backrun-bundle`) once a pending-tx stream exists (needs a paid mempool / builder stream).
2. **Owner steps:** fresh hot wallet via `cast wallet import`, the secrets folder above, the
   LHExecutor deploy on BSC (explicit approval), a small float.
3. **BSC testnet run** (PancakeSwap testnet addresses verified first), then dust on mainnet with the
   kill switch and loss cap tested live.

## Measurement (2026-12-06)
- **Builder stats survive restarts:** the submitter keeps hourly windows per builder (sent, included = landed
  on-chain after this builder accepted it, p50/p95 of its answer time); the engine upserts them into
  `builder_stats` every minute. `GET /builders?hours=` and the **Builders & latency** page read them.
- **Every LIVE sell attempt is an `orders` row** (side `sell`): expected BNB, minOut, tx hash, block, first
  builder, status `filled | reverted | dropped | refused | send-failed`, and the error. A reverted sell is
  replayed at the previous block (`eth_call` from the hot wallet) to read why: the executor's custom error
  by name, the token's / pair's message, or "passes at the previous block" (state changed inside the
  block: price moved or sells switched off). `GET /builders/sells` and the same page list them.
- The menu shows LIVE only while MODE=LIVE, boot checks pass and LIVE is armed; PAPER otherwise.
