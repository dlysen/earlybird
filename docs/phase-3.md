# Phase 3 — Contracts (2026-12-05)

**Gate (spec §12):** every honeypot fixture reverts in `buyGuarded`, normal tokens fill, gas is reported. **Met** (38/38 BSC-fork tests).

## What exists
| File | Contents |
|---|---|
| `contracts/src/LHSwap.sol` | Shared routing: V2 direct pair swap (0.25% fee math, no router), V3 pool swap + `pancakeV3SwapCallback`, Infinity CL via `Vault.lock` → `lockAcquired` → `CLPoolManager.swap` → settle/take (native BNB or ERC-20). All amounts are balance deltas (fee-on-transfer safe). V2/V3 pools are recomputed by CREATE2 and must match, so a fake pool never receives funds. Callbacks: V3 only from the pool in a transient slot, Infinity only from the Vault. Never pays more than `amountIn`, whatever a hook returns |
| `contracts/src/LHExecutor.sol` | `buyGuarded` (buy + same-tx test-sell with buy-tax / sell-tax / round-trip caps, deadline block, builder tip only on success), `sell`, `emergencySell` (owner or keeper), `setKeeper`, `setExitRoute` (cold wallet only), `withdraw` (to the immutable cold wallet only). Ownable2Step, renounce disabled, transient reentrancy lock, not upgradeable. 9.8 KB runtime |
| `contracts/src/LHProbe.sol` | Sim-only: buys, tries a wallet transfer, sells, and **returns** taxes, round trip, gas per leg and the failing stage + revert data. Callable only with `from = 0x0` (eth_call), so it is useless on-chain. Phase 4 injects its runtime code with a state override |
| `contracts/test/LHFixtures.sol` | Our own trap tokens: `TaxToken` (buy/sell tax), `BlacklistOnBuyToken`, `MaxTxToken`, `TransferBlockedToken`; Infinity hooks `RevertOnSellHook`, `FeeTrapHook` (dynamic fee: 0.25% buys, 99% sells) |
| `contracts/test/LHExecutor.t.sol` | 38 BSC-fork tests: pools built on the real PancakeSwap V2/V3/Infinity contracts, plus real CAKE pools |
| `contracts/test.sh` | Syncs `contracts/` → `chain/src/ntls` + `chain/test/ntls` (import rewrite) and runs the suite. Fork URL from `NODE_HTTP_URL` (never printed); without it the suite is skipped |

## Results
| Fixture | V2 | V3 | Infinity |
|---|---|---|---|
| Normal token | fills | fills | fills (native BNB) |
| 5% / 5% tax | fills under 10% caps | reverts (V3 can't take FoT) | — |
| 99% sell tax | `Honeypot(2)` sell tax, or `(3)` round trip | reverts (pool IIA) | reverts (Vault not settled) |
| 50% buy tax | `Honeypot(1)` | — | — |
| Blacklist on buy | `TransferFailed` | reverts | — |
| Max-tx (1 token) | `TransferFailed` | reverts | — |
| Transfer blocked | `TransferFailed` | reverts | reverts |
| Revert-on-sell hook | — | — | reverts |
| 99% fee hook | — | — | `Honeypot(3)` round trip ≥ 98% |
| Real CAKE | fills (round trip < 1%) | fills | — |

**Gas** (`buyGuarded`, fork, 10% test-sell): V2 ~234k (148k without test-sell), V3 ~271k, Infinity CL ~241k; real CAKE V2 239k / V3 294k. Gas report median 193k, max 317k. `sell` median 29k–114k. Probe legs ~72k / 70k.

## Audit (solidity-auditor) and fixes
First verdict **GO-with-fixes**. All findings fixed or documented:
- **H-1 (owner selectors could drain held assets past the value cap):** quotes are BNB only (WBNB; native only on Infinity), a position token can't be WBNB/BNB, every buy is fully `msg.value`-funded, and all test-sell proceeds, sale proceeds and partial-fill leftovers are paid to the owner as BNB in the same tx. The executor holds only positions.
- **H-2 (exit on an attacker route / re-point the keeper):** a position is locked to the route of its first buy; buys, owner sells and keeper sells must all use it. It clears when the position is fully sold. Only the cold wallet can re-point it (`setExitRoute`).
- **L-1:** `owed > amountIn` reverts in both callbacks. **L-3:** V3/Infinity buys require a test-sell. **I-1:** `amountIn` bounded to int256. **I-4:** tip needs a builder. **I-5:** probe callable only from `0x0`; transfer sink is a plain hashed address, not `0xdEaD`.
- **Accepted / documented:** M-1 a compromised keeper can still sell a whole position at a bad price on the recorded route (proceeds go to the owner; send keeper txs privately). L-2 `maxSellTaxBps` is exact only on V2; on V3/Infinity hook skims show up only in `minOut` and `maxRoundTripBps`, so the engine must set both from the probe. I-3 same-tx test-sells can be gamed by delayed traps (position-manager watchers, Phase 5).

## Spec deviations (§7.4)
- **BNB quotes only.** USDT-quoted launches can't be bought by the executor (balance-funded buys were the H-1 hole). Phase 5 strategy skips them, or a later version adds a cold-set USDT cap.
- **Proceeds go to the owner (hot wallet) as BNB**, not held in the executor, so the float recycles and the executor never holds quote assets. Auto-sweep (spec §7.6) still moves profit above the float to cold.
- **`maxRoundTripBps`** added next to `maxSellTaxBps`: it is the only route-independent sell check.
- **Infinity Bin** not supported yet (no Bin launches seen in Phase 2). Bin pools are skipped.

## Verified
- `contracts/test.sh`: 38/38 on a BSC mainnet fork (latest block, our full node). Skips cleanly without `BSC_FORK_URL`.
- Sizes (deploy profile): LHExecutor 9,790 B, LHProbe 6,974 B (limit 24,576).
- CREATE2 constants checked against `getPair` / `getPool` on mainnet (docs/addresses.md).

## Not verified / not done
- No deploy (not needed until Phase 7; anvil has no PancakeSwap). The owner must be an EOA: `makeAddr("owner")` collided with a live forwarding contract on BSC, so the tests now assert their actors have no code.
- Untested: reentrant-token fixture, hooks with return-delta permissions, partial fills, the `owed ≤ amountIn` guard firing.
- Real historical honeypots at fixed blocks need an archive node; our node keeps recent state only.
