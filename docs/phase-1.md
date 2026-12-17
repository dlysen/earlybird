# Phase 1 — Skeleton & chain plumbing (2026-12-05)

**Gate (spec §12):** engine connects and prints the new-block head with lag metrics; the DB migrates. **Met** (except Docker, see below).

## What exists
| Package | Contents |
|---|---|
| `packages/shared` | `LaunchEvent`, `Verdict`, `Order`, `Position`, `HeadSample` types; zod env config (errors name fields, never values); `RollingStats` (allocation-free ring + percentiles) |
| `packages/chain` | viem clients (WS for subscriptions; HTTP own-node → fallback); BSC address book (unsourced = `null`, `requireAddress` fails closed); `HeadMonitor`; `pnpm addresses:verify` |
| `packages/db` | `migrations/001-schema.sql` (spec §8 on MariaDB), Drizzle `mysql-core` mirror, tracked migrate runner (`schema_migrations` + checksum), `smoke`, `sync-mariadb` |
| `apps/engine` | `main.ts` head monitor + periodic summary; `guards.ts` node-lag breaker (pause entries when > `MAX_NODE_LAG_BLOCKS` behind the reference RPC) |
| infra | `docker-compose.yml` (Redis, engine under profile `engine`), `infra/docker/engine.Dockerfile` (permissions-normalized) |

## Measured (NAS → public RPCs, 60 s, BSC mainnet)
| Metric | viem `watchBlocks` | raw `newHeads` (shipped) |
|---|---|---|
| Heads / missed | 86 / 19 | 132 / 0 |
| Lag p50 / p95 | 452 / 533 ms | 231 / 307 ms |
| Interval p50 / p95 | 465 / 1006 ms | 448 / 509 ms |

Lag = local arrival − block time (BEP-520 ms timestamp from `mixHash`), so it includes clock skew.
These numbers are NAS + public RPC; the LIVE engine target is own node on a VPS near the builders.

## Findings
- **viem `watchBlocks` over WS re-fetches every head with `getBlock`** and silently drops the head when that call fails: +1 RTT per block and ~22% heads lost. `HeadMonitor` subscribes to raw `newHeads` instead (HTTP polling remains as a fallback).
- **BSC block timestamps are ms-precise:** seconds in `timestamp`, the 0–999 ms remainder in `mixHash` (BEP-520). `blockTimeMs()` handles it.
- **NAS DNS takes ~2 s** per new connection. viem's 3 s HTTP timeout was too tight → `RPC_TIMEOUT_MS` (default 8000). Another reason the hot path can't live on the NAS.
- **zod enum errors echo the received value** → config errors now print field + issue code only (test guards this).
- **MariaDB `JSON` = `LONGTEXT`:** Drizzle's built-in `json()` returns strings. `schema.ts` uses a custom JSON column that parses on read.
- The engine force-exits 5 s after a signal so a stuck socket can't hang shutdown.

## Verified
- `pnpm typecheck`: 4 projects clean. `pnpm test`: 16/16.
- `pnpm addresses:verify`: 10/10 on-chain checks pass (see `docs/addresses.md`; official-docs check still pending).
- `ntls_dev` provisioned on the shared MariaDB (users scoped to `192.168.100.%` and the Docker range); `pnpm db:migrate` applied 001 and is idempotent; `pnpm --filter @lh/db smoke` round-trips rows through Drizzle and cleans up.

## Not verified
- `docker compose up` / engine image build: Docker on the NAS needs `sudo` with a password. Run:
  `sudo docker compose up -d redis` and `sudo docker compose --profile engine up --build engine`.
- Redis is configured but not used by code yet (Phase 2 pub/sub).

## Commands
```bash
pnpm install
pnpm typecheck && pnpm test
pnpm engine                 # head monitor (RUN_SECONDS=60 for a timed run)
pnpm addresses:verify
pnpm db:migrate             # then: pnpm db:sync-mariadb
```
