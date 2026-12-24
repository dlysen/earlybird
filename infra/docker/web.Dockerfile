# Dashboard: Vite build, served by nginx, which also proxies /api and /ws to the api service.
# Build context = repo root.
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/chain/package.json packages/chain/
RUN pnpm install --frozen-lockfile --filter @lh/web...
COPY packages/shared packages/shared
COPY packages/chain packages/chain
COPY apps/web apps/web
# Wallet settings are baked into the bundle at build time (public values only: chain, RPC, contract,
# Reown project id). Compose passes them from .env; empty = that feature is off.
ARG VITE_CHAIN_ID=56
ARG VITE_RPC_URL=
ARG VITE_EXECUTOR_ADDRESS=
ARG VITE_EXECUTOR_FROM_BLOCK=0
ARG VITE_WC_PROJECT_ID=
ARG VITE_SWAP_ADDRESS=
ENV VITE_CHAIN_ID=$VITE_CHAIN_ID VITE_RPC_URL=$VITE_RPC_URL VITE_EXECUTOR_ADDRESS=$VITE_EXECUTOR_ADDRESS \
    VITE_EXECUTOR_FROM_BLOCK=$VITE_EXECUTOR_FROM_BLOCK VITE_WC_PROJECT_ID=$VITE_WC_PROJECT_ID \
    VITE_SWAP_ADDRESS=$VITE_SWAP_ADDRESS
RUN chmod -R u=rwX,go=rX /app/apps/web /app/packages \
 && pnpm --filter @lh/web build \
 && test -f /app/apps/web/dist/index.html

FROM nginx:1.27-alpine
COPY infra/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
# web-safe perms (dirs 755, files 644): the share's 0700 would make nginx answer 403/404
RUN chown -R root:root /usr/share/nginx/html /etc/nginx/conf.d \
 && find /usr/share/nginx/html -type d -exec chmod 755 {} + \
 && find /usr/share/nginx/html -type f -exec chmod 644 {} + \
 && chmod 644 /etc/nginx/conf.d/default.conf \
 && test -f /usr/share/nginx/html/index.html
