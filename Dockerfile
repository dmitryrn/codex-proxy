# ── Pinned Node runtime shared by build stages ────────────────────────
FROM node:20-slim@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0 AS node-base

# ── Stage 1: Build native TLS addon (Rust → .node) ──────────────────
FROM rust:1-slim@sha256:81099830a1e1d244607b9a7a30f3ff6ecadc52134a933b4635faba24f52840c9 AS native-builder

RUN apt-get update && \
    apt-get install -y --no-install-recommends build-essential python3 && \
    rm -rf /var/lib/apt/lists/*

# Use the pinned official Node image rather than a remote setup script.
COPY --from=node-base /usr/local /usr/local

WORKDIR /native

# Cache Cargo deps first
COPY native/Cargo.toml native/Cargo.lock native/build.rs ./
RUN mkdir src && echo '#[allow(dead_code)] fn main(){}' > src/lib.rs && \
    cargo build --release 2>/dev/null || true

# Build real addon
COPY native/ ./
RUN npm ci && npm run build

# ── Stage 2: Build application ──────────────────────────────────────
FROM node-base AS app-builder

# The checked-in default is loopback-only for local source installs. Containers
# need to listen on all interfaces inside the network namespace so published
# ports and Docker health checks can reach the service.
ENV CODEX_PROXY_HOST=0.0.0.0

# Image-baked config defaults (created at the end of this stage). The server
# reads default files such as model-pricing.yaml straight from here instead of
# relying on them being seeded into the mounted config volume (#907), so a stale
# seed can never shadow a newer price table shipped by the image.
ENV CODEX_PROXY_BUILTIN_DEFAULTS_DIR=/defaults

# Proxy version injected at build time via --build-arg PROXY_VERSION=x.y.z
# Falls back to package.json at runtime if not set.
ARG PROXY_VERSION=unknown
ENV PROXY_VERSION=${PROXY_VERSION}

# build-essential/python3: needed when better-sqlite3 falls back to node-gyp
RUN apt-get update && \
    apt-get install -y --no-install-recommends build-essential python3 && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1) Backend deps
COPY package*.json tsconfig.json ./
COPY scripts/ scripts/
RUN npm ci

# 2) Web deps (separate layer for cache efficiency)
COPY web/package*.json web/
RUN cd web && npm ci

# 3) Copy source
COPY . .

# Release tags are authoritative for Docker images, while package.json on the
# tagged main commit may intentionally lag behind under the tag-only release
# flow. Keep package metadata inside the image aligned with the baked version.
RUN if [ "$PROXY_VERSION" != "unknown" ]; then \
      node .github/scripts/sync-package-version.mjs "$PROXY_VERSION"; \
    fi

# 4) Copy native addon from builder stage (overwrite macOS .node if present)
COPY --from=native-builder /native/codex-tls.linux-*.node /app/native/

# 5) Build frontend (Vite → public/) + backend (tsc → dist/)
RUN cd web && npm run build && cd .. && npx tsc

# 6) Stamp build time for update-checker (COPY . invalidates cache, so this is always fresh)
RUN date -u +%Y-%m-%dT%H:%M:%SZ > /app/.docker-build-time

# 7) Prune dev dependencies. tsx remains because it is a locked runtime dependency.
RUN npm prune --omit=dev

# ── Stage 3: Runtime ────────────────────────────────────────────────
FROM node-base

# The checked-in default is loopback-only for local source installs. Containers
# need to listen on all interfaces inside the network namespace so published
# ports and container health checks can reach the service.
ENV CODEX_PROXY_HOST=0.0.0.0

# Proxy version injected at build time via --build-arg PROXY_VERSION=x.y.z
# Falls back to package.json at runtime if not set.
ARG PROXY_VERSION=unknown
ENV PROXY_VERSION=${PROXY_VERSION}

# curl: needed by full-update.ts
# unzip: needed by full-update.ts to extract Codex.app
RUN apt-get update && \
    apt-get install -y --no-install-recommends curl unzip ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=app-builder --chown=node:node /app /app

EXPOSE 8080 11434

# Ensure data dir exists in the image (bind mount may override at runtime) and
# preserve default config for the one-shot Compose initialization service.
RUN mkdir -p /app/data && \
    cp -r /app/config /defaults && \
    chown -R node:node /app /defaults

COPY docker-entrypoint.sh /
COPY docker-healthcheck.sh /
RUN chmod +x /docker-entrypoint.sh /docker-healthcheck.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD /docker-healthcheck.sh

USER node

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
