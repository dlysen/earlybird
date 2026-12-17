# Holder-lock trap: 2026-12-06 (3 LIVE positions)

## What happened

Three LIVE `open-lp` buys of about 0.0002 BNB each (RIC, BULL🍔, 福气) could not be sold. Every sell reverted with
`TransferFailed(token)`, our executor's error (`LHSwap._transfer`) when the token refuses the transfer to the pool.
After three tries each position was marked TRAPPED.

## Cause

All three tokens run the same contract (code hash `0xb7d4ecb2…74eb6`). Its owner-only functions:
- `setLock(address,uint256)` and `batchSetLock(address[],uint256)` lock a holder's transfers until a given time,
  up to `MAX_LOCK_DURATION` (4 years). `removeLock(address)` lifts a lock and `freezeUntil(address)` reads it.
- A locked holder gets `Token is frozen: transfer not allowed yet` on every transfer, whatever the amount or
  destination.
- `airdrop(address,bytes,…)` produced about 20k fake transfers, which makes the token look busy.

Right after each of our buys, the owner's tooling locked our executor for 150,000 s (about 41 h 40 min). The lock
is per holder: on RIC some EOAs and the router could still move tokens, while other bot contracts were frozen like
ours. The owners of BULL and RIC sold after we bought.

**Why our checks missed it:**
- The buy's in-tx test-sell passed, because the lock lands in a later tx.
- The bytecode scan didn't know these functions.
- The paper and shadow lanes showed profits on this template: their sell sim sells from a fresh address, which
  is never locked.

Our record on the template: 8 launches; 6 LIVE positions (3 closed, about −0.00036 BNB; 3 trapped).

## Fixes

1. **Scan** (`risk/static.ts`): a new `freeze` power covers the lock functions (`setLock`, `batchSetLock`,
   `removeLock`, `freezeUntil`, `freeze…`, `setFrozen`, `isFrozen`, `lockAddress`, `lockWallet`).
   - It becomes a new risk mark, `holder-lock` (−40 points).
   - Add `holder-lock` to `RISK_RULES` to refuse such buys on the real book.
   - The Scout contract gate fails a token whose owner keeps this power.
2. **Template blocked:** the code hash is in `scam_code` (rugs = 3), so `scam-template` refuses any launch with
   this exact code.
3. **Recovery** (`positions/recovery.ts`): when the executor's transfer reverts, the recovery reads the token's
   `freezeUntil(executor)`.
   - A future unlock time schedules the next check 30 s after it.
   - The Retry sell button says "the token locks our executor until …".
   - LIVE trapped positions stay in the sweep for `TRAP_RECOVERY_LIVE_WINDOW_DAYS` (14). The normal window is
     24 h, and these locks last about 42 h.

## The three positions

| Token | Lock ends (UTC) | Lock ends (Manila) |
|---|---|---|
| RIC | 2026-12-08 13:25 | 21:25 |
| BULL🍔 | 2026-12-08 13:31 | 21:31 |
| 福气 | 2026-12-08 13:34 | 21:34 |

After the rebuild, recovery sells each one by itself once its lock ends, if the pool still holds
`TRAP_RECOVERY_MIN_POOL_BNB` and the tokens are worth more than 3× the sell gas. The owner can also extend the
lock before then.
