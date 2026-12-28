# syntax=docker/dockerfile:1.7
#
# Multi-target build for PulseHook. Targets:
#   api        NestJS management API + C++ native webhook ingress (port 8080)
#   worker     BullMQ delivery worker + event.outbox-publish job
#   dashboard  Next.js admin UI (standalone server)
#   migrate    one-shot `prisma migrate deploy`
#
# The Rust crypto module and the C++ ingress addon are compiled INSIDE the
# build stage (cargo, cmake + ninja, pinned llhttp/simdjson/liburing sources
# fetched by CMake with SHA-256 checks), so the .node binaries always match
# the runtime image's OS, CPU architecture and libc (glibc/bookworm) — never
# a binary copied from a developer machine.

ARG NODE_VERSION=22.23.2
ARG PNPM_VERSION=9.15.0

# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    TURBO_TELEMETRY_DISABLED=1 \
    NEXT_TELEMETRY_DISABLED=1 \
    CHECKPOINT_DISABLE=1
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
WORKDIR /repo

# ---------------------------------------------------------------------------
FROM base AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential ca-certificates curl openssl cmake ninja-build \
 && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path

# Dependency layer keyed only on the lockfile, so source edits don't refetch.
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch --frozen-lockfile

COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --offline --frozen-lockfile
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry \
    pnpm exec turbo run build \
      --filter=@pulsehook/api... --filter=@pulsehook/worker... --filter=@pulsehook/dashboard

# Self-contained production trees (workspace packages copied in, dev deps
# excluded). Lifecycle scripts are skipped: everything that needs building
# (native addon, Prisma client) was built above and is shipped via `files`.
ENV npm_config_ignore_scripts=true
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @pulsehook/api --prod deploy /out/api \
 && pnpm --filter @pulsehook/worker --prod deploy /out/worker

# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
USER node

# ---------------------------------------------------------------------------
FROM runtime AS api
COPY --from=build --chown=node:node /out/api /app
COPY --from=build --chown=node:node /repo/LICENSE /repo/NOTICE /app/
# 3000 management API (Express), 8080 webhook ingress (native addon, io_uring or epoll)
EXPOSE 3000 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------------------
FROM runtime AS worker
COPY --from=build --chown=node:node /out/worker /app
COPY --from=build --chown=node:node /repo/LICENSE /repo/NOTICE /app/
EXPOSE 9464
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.WORKER_HEALTH_PORT||9464)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------------------
FROM runtime AS dashboard
ENV PORT=3001 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/standalone /app
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/static /app/apps/dashboard/.next/static
COPY --from=build --chown=node:node /repo/LICENSE /repo/NOTICE /app/
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/dashboard/server.js"]

# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS migrate
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g prisma@5.22.0 && npm cache clean --force
WORKDIR /migrate
COPY prisma ./prisma
USER node
CMD ["prisma", "migrate", "deploy", "--schema", "prisma/postgres/schema.prisma"]
