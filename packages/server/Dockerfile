FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages packages
RUN pnpm install --frozen-lockfile --filter @coedit/server... --filter @coedit/web...
RUN pnpm --filter @coedit/server build && pnpm --filter @coedit/web build

FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/coedit.sqlite
WORKDIR /app
COPY --from=build /repo/packages/server/dist ./dist
COPY --from=build /repo/packages/web/dist ./dist/web
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/v1/health || exit 1
CMD ["node", "--enable-source-maps", "dist/main.cjs"]
