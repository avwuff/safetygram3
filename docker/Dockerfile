# syntax=docker/dockerfile:1.7
#
# Safetygram 3: one image with the Node server (runs TypeScript directly via
# Node's type stripping) and the pre-built web UI.
#
# Native pieces (tdjson, better-sqlite3, argon2) come as prebuilt binaries for
# linux x64/arm64 glibc, so no compiler toolchain is needed.

ARG NODE_VERSION=24.22.1

# ---------------------------------------------------------------- build stage
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /src
RUN corepack enable

# Dependency manifests first, for layer caching.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN pnpm --filter @safetygram/web build

# Production-only dependency tree for the server.
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules && \
    pnpm install --frozen-lockfile --prod --filter @safetygram/server...

# -------------------------------------------------------------- runtime stage
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /src/package.json /src/pnpm-workspace.yaml ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/shared ./packages/shared
COPY --from=build /src/apps/server/package.json ./apps/server/package.json
COPY --from=build /src/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /src/apps/server/src ./apps/server/src
COPY --from=build /src/apps/server/migrations ./apps/server/migrations
COPY --from=build /src/apps/web/dist ./apps/web/dist

ENV NODE_ENV=production \
    SAFETYGRAM_LISTEN_HOST=0.0.0.0 \
    SAFETYGRAM_LISTEN_PORT=40490 \
    SAFETYGRAM_DATA_DIR=/data \
    SAFETYGRAM_MEDIA_DIR=/data/media \
    SAFETYGRAM_IMPORTS_DIR=/imports \
    SAFETYGRAM_WEB_DIR=/app/apps/web/dist

RUN mkdir -p /data/media /imports

# Starts as root, fixes ownership of /data and /data/media, then drops to
# PUID:PGID (see entrypoint.sh). The sed strips CRLFs from Windows checkouts.
COPY docker/entrypoint.sh /usr/local/bin/safetygram-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/safetygram-entrypoint && chmod 0755 /usr/local/bin/safetygram-entrypoint
ENTRYPOINT ["/usr/local/bin/safetygram-entrypoint"]

VOLUME ["/data"]
EXPOSE 40490

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:40490/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

WORKDIR /app/apps/server
CMD ["node", "src/main.ts"]
