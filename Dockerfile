# caka container — build the frontend, then run the BFF.
#
# Multi-arch (linux/amd64 + linux/arm64): the homelab cluster is arm64, CI
# builds both. Bun's official images are multi-arch and slim.
#
# The server keeps Bun's HTML import (../index.html from src/server) for the
# SPA shell, but in production it prefers the pre-built dist/ bundle from the
# build stage; src/ ships whole so TS imports (generated protos, components)
# resolve at runtime — Bun transpiles on the fly.

FROM oven/bun:1.4.3-slim AS build
WORKDIR /app

# Dependencies first (layer cache)
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Build the frontend into dist/
COPY . .
RUN bun run build

FROM oven/bun:1.4.3-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Production deps only
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json bun.lock tsconfig.json bunfig.toml ./
COPY src ./src
COPY styles ./styles

# Non-root user per pod security baseline.
RUN groupadd -r -g 10000 caka && useradd -r -u 10000 -g caka caka && chown -R caka:caka /app
USER caka

EXPOSE 8080
ENTRYPOINT ["bun", "src/server/index.ts"]
