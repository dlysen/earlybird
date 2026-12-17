# Launch checks: mint, LP lock, price (2026-12-05)

Early slice of the Phase 4 risk engine, built so the feed can show which launches are worth considering.

## What runs
`LaunchCheckWatcher` checks each launch now, then at +30 s, 1, 2, 5, 10, 15, 30 and 60 min, and stops early once liquidity is pulled. Results go to `launch_checks` (migration 003) and Redis `lh:checks`. The API joins them onto `/launches` (`checks` field, `?safety=safe|risky|rugged|pending`), and the web feed patches rows live.

| Check | How |
|---|---|
| Mint | `eth_simulateV1`: `totalSupply` → mint call (5 common selectors) from owner / liquidity adder / deployer → `totalSupply`. `yes` = supply rose; `function` = selector in bytecode or upgradeable proxy; `no` otherwise |
| Upgradeable | EIP-1967 implementation / beacon slots |
| LP (V2) | LP balances of `0xdEaD`, `0x0` (minus the 1000 minimum liquidity), PinkLock, and the mint recipients. `removed` = LP supply < 10% of minted; `burned`/`locked` = ≥ 95% safe; `dev-held` = ≥ 50% with the adder |
| LP (V3 / Infinity CL) | position NFT owner and pool liquidity. `removed` = liquidity < 10% of first or NFT burned |
| Price / mcap / liquidity | from reserves or `sqrtPriceX96`; launch, now, peak; liquidity now and peak |

| Drained | V2: the LP is still in place (often locked) but the quote reserve fell below 10% of its peak (or of the liquidity at detection), **or** the pool holds more tokens than `totalSupply()` (forged balances) |
| Scam template | runtime-code fingerprint (keccak, Solidity metadata stripped). Learned from every forged-supply drain into `scam_code` (migration 006); a new launch with the same code is flagged `knownScam` before it dumps. LP pulls are not learned: plain ERC-20 code is shared by honest and rug launches |
| Name / symbol / decimals | one multicall per launch (bytes32 fallback); text stripped of control characters, capped at 64 / 32 chars |

**Safe** (API SQL and `apps/web/src/lib/safety.ts`, kept in step): renounced or no owner, mint `no`, not upgradeable, not a known scam template, LP burned or locked ≥ 30 days. **Rugged** = LP removed or pool drained.

## Locked LP is not enough (found 2026-12-05)
24 launches in a day had 100% of their LP locked in PinkLock "forever" within seconds. 22 of them were drained anyway: total supply reads 1e10 tokens, but the pool ended up holding ~87,000× that (balances created without a Transfer from 0x0) and the BNB side was sold out to dust. Two bytecode families (1,312 B and 2,942 B), fake names (tokenized stocks, "[Fake] FLAP"), 8 decimals. The remaining 2 shared the same code and are now flagged before their dump. A full Phase 4 bytecode scan / balance-forging probe is still the real fix.

## First backfill (212 launches, last 24 h)
V2: 166 removed, 20 locked (PinkLock; later 18 of them found drained, see below), 16 dev-held, 1 moved. V3 and Infinity: dev-held. About 78% of the launches that passed the 3 BNB gate had their liquidity pulled, most within 10–20 minutes.

## Limits
- One-tx liquidity pulls can't be escaped by reacting after the block. The defence is not buying dev-held LP. Mempool or builder streams (Phase 7) would be needed to front-run a pull.
- PinkLock is the only locker recognised; other lockers show as `moved` (counted as not safe).
- The mint simulation tries common signatures only; unusual mint paths show as `function` or `no`.
- Liquidity-drop auto-sell belongs to the Phase 5 position manager.
