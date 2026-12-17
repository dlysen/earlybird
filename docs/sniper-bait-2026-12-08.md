# Sniper-bait pools: why LIVE lost while PAPER won (2026-12-08)

## What we saw

| Open LP, Dec 5–7 | Trades | Wins | Avg result | LP pull / drain exits |
|---|---|---|---|---|
| LIVE | 67 | 1 | −90% | 64 (96%) |
| PAPER | 117 | 80 | +22% | 35 (30%) |

LIVE exits came a median 5 s after the buy, and the price never rose first.

## Cause

One wallet network runs bait pools. Its seed wallet is `0x7488d5da…` (with `0x4ea29ece…` and `0x74049aa3…`).
1. A fresh wallet adds about 7–8 BNB of LP. The seed wallet makes a dust buy 1–2 blocks later.
2. **If an outside buyer gets in before their pump,** the LP is pulled about 35 blocks (~15 s) after that buy.
3. **If nobody does,** a scripted pump runs: 6–7 buys of about 0.6 BNB in total, from block +28 to +45.

Dec 7, 14:00–17:45 UTC: this network seeded 18 pools.
- Our LIVE executor bought 4 of them (~+9 blocks after the LP add). All 4 were pulled at +34..36 blocks, with no
  other buyer.
- Of the 14 we didn't buy, 13 were not pulled within 300 blocks.

**PAPER never buys for real, so it never triggered the pull and rode the pump.** Its wins on these pools could
not have been made real. Other pump networks exist too: the PAPER winners AND, SHIB and SEC share 15 buying
wallets, and launcher `0x37dc44b6…` rugged 818 of its 821 launches.

## Fixes (apps/engine/src/risk/poolFlow.ts)

1. **Entry gate:** before an entry, the trader reads the pool's Swap logs since the LP add.
   - It needs `ENTRY_MIN_BUYERS` (3) **independent buyers**: distinct senders, each buying at least
     `ENTRY_MIN_BUYER_BNB` (0.005). The deployer, learned bait wallets and our executor don't count.
   - Fewer than that → `few-buyers`. The real book waits; a later check can still enter within the 10-minute
     window.
   - A pool whose first swapper is a learned bait wallet → `bait-seeded`. It's final for everyone (in `NEVER`).
   - A failed read → `flow-unknown`: the real book never enters blind.
2. **Learning:** when a LIVE buy ends in an LP pull within `BAIT_LEARN_WITHIN_BLOCKS` (60) of our buy, with no
   real buyer besides us, every wallet that swapped the pool before the pull is added to the red flags
   (`wallet`, source `auto`).
   - At start, the engine also checks the last 3 days of LIVE LP-pull exits (backfill). On Dec 7's four pools
     this learns `0x7488d5da…`, which then blocks the rest of its pools as `bait-seeded`.
3. **Honest paper:** a PAPER entry made with **no** independent buyer yet is booked as an LP pull
   `BAIT_PULL_BLOCKS` (35) later, at zero.
   - The new lane `shadow-first-buyer` (old LIVE entries, no buyer check, LIVE's exits) shows what entering
     first really costs.
   - Every other lane obeys the gate.

## Checked on past data

- **The four LIVE losses (SOCM, CPA, PRX, AVA):** at the moment of our buy the gate said `few-buyers`
  (0 independent buyers), so it would have refused all four.
- **Past PAPER entries:** most were `few-buyers` at +10..+120 blocks. Their gains came from scripted pumps that
  a real buy would have aborted. A few (AND, QAURA, PEPE) reached 3 buyers by +120 blocks.

The bot will trade far less, which is expected.

## Limits

- After a restart, a resumed paper position loses its assumed pull block (it isn't saved).
- A pump network's own wallets can still count as "independent" until a LIVE rug teaches them. The
  `shadow-first-buyer` lane and the learning measure this.
