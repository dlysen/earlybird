# Dashboard: Vite build, served by nginx, which also proxies /api and /ws to the api service.
# Build context = repo root.
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @lh/web...
COPY apps/web apps/web
RUN chmod -R u=rwX,go=rX /app/apps/web \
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
