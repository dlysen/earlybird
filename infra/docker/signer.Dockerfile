# Signer (spec §7.6): its own minimal image, only the signer and its two workspace deps.
# No network at runtime (compose: network_mode none), read-only root, runs as node.
# The keystore and its passphrase arrive as compose secrets from OUTSIDE the SMB share; nothing
# secret is ever copied into this image (.dockerignore excludes .env, secrets/, *keystore*).
FROM node:22-alpine
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate && apk add --no-cache tini

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/chain/package.json packages/chain/
COPY apps/signer/package.json apps/signer/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @lh/signer... && pnpm store prune

COPY packages/shared packages/shared
COPY packages/chain packages/chain
COPY apps/signer apps/signer

# CLAUDE.md permissions checklist: normalize what came from the ACL'd share; fail the build if the
# entrypoint is missing. /run/lh = socket dir (shared volume with the engine), state = daily spend.
RUN chown -R root:root /app/packages /app/apps \
 && chmod -R u=rwX,go=rX /app/packages /app/apps \
 && test -f /app/apps/signer/src/main.ts \
 && mkdir -p /run/lh /var/lib/lh-signer \
 && chown node:node /run/lh /var/lib/lh-signer \
 && chmod 750 /run/lh && chmod 700 /var/lib/lh-signer

USER node
WORKDIR /app/apps/signer
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--import", "tsx", "src/main.ts"]
