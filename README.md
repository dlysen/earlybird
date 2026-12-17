# LaunchHunter (earlybird)

BSC new-token launch sniper: multi-source discovery, sub-block risk screening, guarded on-chain execution,
automated exits, React dashboard + Telegram. Default mode is `PAPER`.

- **Spec / source of truth:** `CLAUDE.md`
- **Status:** see `sessions/MILESTONES.md`
- **Layout:** pnpm + Turborepo monorepo (`packages/*`, `apps/*`, `contracts/`)

## Setup
```bash
corepack enable && pnpm install
cp .env.example .env   # fill in; never commit
```

## Run (dev)
```bash
pnpm engine                       # discovery → feed file, MariaDB, Redis lh:events + lh:health
pnpm --filter @lh/api start       # read-only API on 127.0.0.1:8796 (no auth yet: keep it on loopback)
pnpm --filter @lh/web dev         # dashboard on 127.0.0.1:5179 (proxies /api and /ws)
```
