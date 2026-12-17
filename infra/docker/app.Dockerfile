# One Node image for the engine, the API and the Telegram service (different commands in compose).
# Build context = repo root. node_modules are installed inside the image (linux), so the NAS/Mac
# node_modules never matter. TypeScript runs through tsx, like in dev.
FROM node:22-alpine
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate && apk add --no-cache tini

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/chain/package.json packages/chain/
COPY packages/db/package.json packages/db/
COPY apps/engine/package.json apps/engine/
COPY apps/api/package.json apps/api/
COPY apps/telegram/package.json apps/telegram/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @lh/engine... --filter @lh/api... --filter @lh/telegram... \
 && pnpm store prune

COPY packages/shared packages/shared
COPY packages/chain packages/chain
COPY packages/db packages/db
COPY apps/engine apps/engine
COPY apps/api apps/api
COPY apps/telegram apps/telegram

# Workspace is a Synology share with DSM ACLs: normalize what we copied (CLAUDE.md permissions
# checklist), and fail the build (not the container) if an entrypoint is missing.
# /data/feed = the engine's NDJSON launch archive (a named volume, so no ACL'd bind mount).
# /run/lh = the signer socket (named volume shared with the signer container).
RUN chown -R root:root /app/packages /app/apps \
 && chmod -R u=rwX,go=rX /app/packages /app/apps \
 && test -f /app/apps/engine/src/main.ts \
 && test -f /app/apps/api/src/main.ts \
 && test -f /app/apps/telegram/src/main.ts \
 && mkdir -p /data/feed /run/lh && chown -R node:node /data /run/lh

USER node
ENTRYPOINT ["/sbin/tini", "--"]
# compose sets working_dir + command per service
CMD ["node", "--import", "tsx", "src/main.ts"]
