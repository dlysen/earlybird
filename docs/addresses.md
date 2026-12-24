# Address & ABI Verification Log

Every address and ABI used by the engine must be logged here with its official source.
Two checks per address: **(1) official docs page** and **(2) on-chain consistency**
(bytecode present, and for event sources: topic0 computed from the declaration matches real logs).
LIVE needs both.

## BSC mainnet (56)

### Tokens & PancakeSwap V2/V3

| Name | Address | Official source | On-chain check |
|---|---|---|---|
| WBNB | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | pending | 2026-12-05 PASS: code, `symbol()=WBNB`, equals `router.WETH()` |
| USDT (BSC-USD) | `0x55d398326f99059fF775485246999027B3197955` | pending | 2026-12-05 PASS: code, `symbol()=USDT`, `decimals()=18` |
| PancakeSwap V2 router | `0x10ED43C718714eb63d5aA57B78B54704E256024E` | pending | 2026-12-05 PASS: `factory()` = V2 factory, `WETH()` = WBNB |
| PancakeSwap V2 factory | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` | pending | 2026-12-05 PASS: `allPairsLength()=3,869,113`; `PairCreated` + pair `Mint` decoded from a real tx (fixture `v2-pair-and-mint`) |
| PancakeSwap V3 factory | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` | [developer.pancake.xyz/contracts/v3/addresses](https://developer.pancake.xyz/contracts/v3/addresses) | 2026-12-05 PASS: tick spacings 1/10/50/200; `PoolCreated`/`Initialize`/`Mint` decoded (fixture `v3-pool-init-mint`) |
| PancakeSwap V3 SmartRouter | `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4` | same | 2026-12-05 code 24,316 B (Phase 4 use) |
| PancakeSwap V3 QuoterV2 | `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997` | same | 2026-12-05 code 8,331 B (Phase 4 use) |
| PancakeSwap V2 pair init code hash | `0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5` | PancakeSwap V2 docs (PancakeLibrary `pairFor`) | 2026-12-05 PASS: CREATE2(factory, CAKE/WBNB) = `getPair` = `0x0eD7e529…4fD0` (LHExecutor pool check) |
| PancakeSwap V3 PoolDeployer | `0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9` | [developer.pancake.xyz/contracts/v3/addresses](https://developer.pancake.xyz/contracts/v3/addresses) | 2026-12-05 PASS: equals V3 factory `poolDeployer()` |
| PancakeSwap V3 pool init code hash | `0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2` | PancakeSwap v3 periphery `PoolAddress.sol` | 2026-12-05 PASS: CREATE2(deployer, CAKE/WBNB/2500) = `getPool` = `0x133B3D95…96BF` |
| CAKE (test fixture only) | `0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82` | PancakeSwap docs | 2026-12-05 `symbol()=Cake`; used by the fork tests as the real-token fill |
| USD1 (WLFI) | `0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d` | **NOT FOUND (official)**; Chainlink CCIP directory + press only | has code, ERC-20 Transfer/Approval logs. **Kept `null` in the address book until an official page confirms it.** |

### PancakeSwap Infinity

Source: [developer.pancake.xyz/contracts/infinity/resources/addresses](https://developer.pancake.xyz/contracts/infinity/resources/addresses) ("BNB & Base");
events from `pancakeswap/infinity-core` `ICLPoolManager.sol` / `IBinPoolManager.sol` (PoolId → `bytes32`, Currency/IHooks → `address`).

| Name | Address | On-chain check (2026-12-05) |
|---|---|---|
| Vault | `0x238a358808379702088667322f80aC48bAd5e6c4` | code 8,347 B; settles CL liquidity (USDT transfer matched decoder within 3e-10) |
| CLPoolManager | `0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b` | code 20,885 B; `Initialize` `0x426cc62f…` and `ModifyLiquidity` `0xf208f491…` found in real logs; fixture `infinity-cl-init-modify` |
| BinPoolManager | `0xC697d2898e0D09264376196696c51D7aBbbAA4a9` | code 23,821 B; **`Initialize`/`Mint` not seen in a ~7.5 h window**: topic from source declaration only; amounts packing (x low 128 / y high 128) unconfirmed |
| CLPositionManager | `0x55f4c8abA71A1e923edC303eb4fEfF14608cC226` | listed; seen as `to` of pool-creation txs |
| BinPositionManager | `0x3D311D6283Dd8aB90bb0031835C8e606349e2850` | listed, not used yet |

Executor ABI (Phase 3): `IVault.lock/sync/settle/take`, `ILockCallback.lockAcquired`, `ICLPoolManager.swap/initialize/modifyLiquidity`, `ICLHooks.beforeSwap` and `PoolKey`/`BalanceDelta` from `pancakeswap/infinity-core` `src/` (main, read 2026-12-05). BalanceDelta: amount0 high 128 / amount1 low 128, positive = owed to the caller; `amountSpecified < 0` = exact input. Confirmed by the BSC-fork tests (native-BNB pool init, liquidity, swaps both ways).

Hook bitmap: `parameters & 0xffff` (`ParametersHelper.getHooksRegistrationBitmap`, OFFSET_HOOK = 0); CL bit names from `ICLHooks.sol`.

### Launchpads

| Name | Address | Official source | On-chain check (2026-12-05) |
|---|---|---|---|
| four.meme TokenManager2 | `0x5c952063c7fc8610FFDB798152D69F0B9550762b` | [four-meme-community/fourmeme-docs integration-guide.md](https://raw.githubusercontent.com/four-meme-community/fourmeme-docs/main/docs/integration-guide.md); ABI `contracts/interfaces/ITokenManager2.sol` | `TokenCreate` `0x396d5e90…`, `TokenPurchase` `0x7db52723…`, `TokenSale` `0x0a5575b3…` match real logs (102 creates / 3 h). **`TradeStop` / `LiquidityAdded` NOT seen in 100k blocks (~12.5 h)**: docs look stale for graduation. Two undocumented 32-byte events (`0x48063b12…`, `0x741ffc46…`) accompany each buy/sell. Token vanity suffix is now `…ffff` (spec said `…4444`). |
| four.meme TokenManagerHelper3 | `0xF251F83e40a78868FcfA3FA4599Dad6494E46034` | same | code 1,101 B; not used yet |
| Flap Portal | `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` (v5.23.1) | [docs.flap.sh deployed-contract-addresses](https://docs.flap.sh/en/flap/v2/developers/deployed-contract-addresses); events from "build-an-indexer" (signatures only) | `TokenCreated`, `TokenQuoteSet`, `TokenBought`, `TokenSold`, `LaunchedToDEX` `0x6e4f4763…` match real logs. Graduations can be non-BNB quoted (fixture: BTCB). Token vanity suffix `…7777`. `FlapTokenCLPoolCreated` not seen. |

Unset addresses stay `null` in `packages/chain/src/addresses/bsc.ts`; `requireAddress()` throws on them (fail closed).

### Launch checks (mint / LP / price, 2026-12-05)

Used by `apps/engine/src/risk/launchChecks.ts`. **Official source pending** for PinkLock (no official address page found yet); each entry is confirmed on-chain only.

| Name | Address | Source | On-chain check (2026-12-05) |
|---|---|---|---|
| PinkLock V2 | `0x407993575c91ce7643a4d4cCACc9A98c36eE1BBE` | **NOT FOUND (official)**; seen as LP recipient in real launch receipts | `getTotalLockCount()` = 1,122,960, `allLpTokenLockedCount()` = 249,434; `getLocksForToken(token,start,end)` returns `(id, token, owner, amount, lockDate, tgeDate, tgeBps, cycle, cycleBps, unlockedAmount, description)[]`; `tgeDate` = unlock time (some ms-scale: > year 3000 treated as forever). 3 live launches locked within ~12 s |
| PancakeSwap V3 NonfungiblePositionManager | `0x46A15B0b27311cedF172AB29E4f4766fbE7F4364` | PancakeSwap v3 docs (periphery) | `name()` = "Pancake V3 Positions NFT-V1"; `factory()` = V3 factory; `deployer()` = PoolDeployer |
| Infinity CLPositionManager | `0x55f4c8abA71A1e923edC303eb4fEfF14608cC226` | Infinity address page (above) | position NFTs minted to the liquidity adder on CL launches |

### Builder endpoints (private tx submission, checked 2026-12-05)

Used by `packages/shared/src/live.ts` (`loadLiveConfig`) and `apps/engine/src/execution/submit.ts`. One signed
tx goes to every configured endpoint in parallel; each answers with the tx hash (checked against ours).

| Builder | URL | Method / params | Auth | Source | Check (2026-12-05) |
|---|---|---|---|---|---|
| 48Club | `https://rpc.48.club` | `eth_sendRawTransaction` `[0x-raw]` (the builder also accepts `eth_sendPrivateTransaction`) | none (48 Soul Point only for `…With48SP`) | docs.48.club/privacy-rpc.md, docs.48.club/puissant-builder/send-privatetransaction | `eth_chainId` = 0x38. FAQ says `eth_call` to `0x…48` returns `0x30`; it returned `0x` |
| BlockRazor (public RPC) | `https://bsc.blockrazor.xyz/fullprivacy` | `eth_sendRawTransaction` `[0x-raw]` | none | docs.blockrazor.io/transaction-submission/rpc/bsc/bsc-rpc-endpoint | `eth_chainId` = 0x38. `fullprivacy`: revert protection ON, nothing disclosed, no rebate, forwards to mainstream builders. `default` has revert protection OFF, so not used |
| BlockRazor (builder) | `https://rpc.blockrazor.builders` (regional: tokyo/frankfurt/virginia/dublin `.builder.blockrazor.io`) | `eth_sendPrivateTransaction` `[0x-raw]` | `Authorization: <token>` (`BLOCKRAZOR_AUTH`) | docs.blockrazor.io/transaction-submission/block-builder/send-privatetransaction | not probed (needs a token) |
| bloXroute | `https://api.blxrbdn.com` | `bsc_private_tx` `{transaction: raw without 0x, mev_builders?}` | `Authorization` (`BLOXROUTE_AUTH`, required: Cloud API only) | docs.bloxroute.com/bsc/submit-transactions/bsc-private-transactions | HTTP 401 without auth (expected). Private txs are auto-enrolled in BackRunMe |

Not used: bundles (`eth_sendBundle`, `noMerge`) until a pending-tx stream exists; bloXroute's public `blxr_tx`.
No documented rate limits on any of the four.

### Our contracts (BSC mainnet)

| Contract | Address | Deploy | Check (2026-12-05) |
|---|---|---|---|
| LHExecutor | `0xd325412d277955BEaE171511d59D0958D2cbB463` | tx `0x64e7d262755c7225d48a63cd9b751990e55bc92da695202db3250ace491a78df`, block 137575459, from the hot wallet | runtime code = our build (immutables masked); `owner()` = hot `0xef7ac7a8759F738cbA69c70e92c220511ab6B467`, `COLD_WALLET_ADDRESS()` = `0x91427Aad3a34baAFFa2C2cfE1dB67D43Ec3D9BC4`, `keeper()` = none, `WBNB()` OK. Record: `chain/deployments/ntls.56.json` |

## Popular tokens swap (2026-12-17)

| Item | Address | Check (2026-12-17) |
|---|---|---|
| PancakeSwap V3 SwapRouter | `0x1b81D678ffb9C0263b24A97847620C99d213eB14` | `factory()` = V3 factory `0x0BFb…1865`, `WETH9()` = WBNB (cast, also confirmed by the auditor) |
| PancakeSwap V3 QuoterV2 | `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997` | `factory()` = V3 factory; quotes verified live (100 USDT → 1.75 SOL) |
| EarlyBirdSwap | `0x70b588f70566C7F7c9aD4F941c44e309a8530E03` | Deployed 2026-12-18, block 139918086, tx `0xc665…c6e8`. owner + fee recipient = cold `0x9142…9BC4`, fee 30 bps (max 100), not paused; routers/WBNB/USDT read back. `VITE_SWAP_ADDRESS` set |

Top-20 token list (BEP-20 addresses, decimals, Binance pair): `packages/shared/src/popular.ts`. Pools checked for depth on V2 and V3 the same day; TON, XLM, ATOM and ETC were dropped for thin pools.
