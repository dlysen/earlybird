# Phase 8 — Replay / backtest & tuning

Goal (spec §12): replay recorded launches to evaluate filters and exit rules before risking money.

## How it works

```
launches (MariaDB)  ──▶  collect  ──▶  data/replay/paths/<pool>.json.gz   (per-block V2 reserves)
verdicts, positions ──┐                         │
                      └────────────▶  report  ◀─┘  ──▶  docs/phase-8-report.md
```

- **`apps/replay/src/collect.ts`**: for every recorded V2/WBNB launch, `eth_getLogs` of the pool's `Sync`
  events from the launch block for 9,000 blocks (~67 min, covers the 60 min max hold); keeps the last
  reserves of each block. Files are git-ignored (`data/`).
- **`apps/replay/src/sim.ts`**: pure replay of one launch. Buys 2 blocks after the launch block at the
  recorded reserves, then runs the engine's own `decideExit` / `emergencyOf` (`apps/engine/src/positions/exits.ts`)
  on every block where the pool changed, filling each exit on the next block like the paper manager.
- **`apps/replay/src/report.ts`**: entry sets (what each paper book/lane really entered, at its own entry
  block from `opened_at − detected_at`, plus every launch) × exit grid × fill mode,
  calibration against what the paper lanes booked, entry-speed sensitivity.

```bash
pnpm --filter @lh/replay collect   # fetch new paths (idempotent)
pnpm --filter @lh/replay report    # write docs/phase-8-report.md
```

## Fill modes (why two)

The paper manager sells an emergency exit into whatever is left in the pool, with no sell check. After a
drain that means "grabbing leftovers", which a real sell rarely gets (the rugger and faster bots take it,
or the sell reverts). Example: P=NIS shadow trades booked +0.04 BNB on the last 25% sold *after* the pool
lost 99% of its BNB. So every result is shown twice:

- **optimistic** = the paper manager's model;
- **conservative** = an emergency exit into a pool with < 10% of its entry BNB returns nothing.

## RPC log window (important)

BNB's `bsc-dataseed` refuses `eth_getLogs` ranges ("limit exceeded"). `bsc-rpc.publicnode.com` serves
them fast (10,000 blocks in ~2 s) but keeps only about the last **10–14 h** of logs: older launches come
back empty, silently. Free alternatives tried (drpc: 100 blocks max, BlockRazor: 25, others refuse or
rate-limit) don't help. So the collector must run **every hour**: `apps/replay/collect-hourly.sh`,
scheduled in DSM Task Scheduler (user `admin`). A launch with no `Sync` at all is reported as failed and
not saved, so it is never mistaken for collected.

## Known limits

- Entry-time reasons come from saved verdicts; some were overwritten by engine restarts before the
  2026-12-05 fix (`115344b`).
- Taxes come from the paper positions where one existed, else 0; a token is unsellable only if a paper
  lane got TRAPPED on it. Launches no lane entered have no sell check.
- Our buy does not move the replayed pool (dust size). Exits ignore the engine's re-simulation delay.
- V2/WBNB launches only (most of the flow; four.meme graduations land on V2 too).
