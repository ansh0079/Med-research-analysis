# ==========================================
# Production Dockerfile
# Multi-stage build for the Medical Research
# Intelligence Platform backend + frontend
#
# Serves both web and worker roles:
#   Web (default): CMD ["node", "server.js"]
#   Worker:        command: ["node", "server/worker.js"]  (set in docker-compose)
# ==========================================

# ---- Build stage ----
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# better-sqlite3 (a devDependency — tests and the sqlite-migration script only)
# carries a binding.gyp, so this stage's full `npm ci` compiles it from source;
# older npm does that even though the package bundles prebuilt binaries.
# The slim image has no toolchain by default, and the build failed here (2026-10-02).
# The production stage installs with --omit=dev, so this never ships.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

# Build-time args for VITE_ vars (baked into the frontend bundle by Vite)
ARG VITE_SENTRY_DSN
ARG VITE_SENTRY_ENV=production
ARG VITE_SENTRY_ORG
ARG VITE_SENTRY_PROJECT
ARG VITE_APP_VERSION=2.0.0
ARG SENTRY_AUTH_TOKEN

ENV VITE_SENTRY_DSN=$VITE_SENTRY_DSN
ENV VITE_SENTRY_ENV=$VITE_SENTRY_ENV
ENV VITE_SENTRY_ORG=$VITE_SENTRY_ORG
ENV VITE_SENTRY_PROJECT=$VITE_SENTRY_PROJECT
ENV VITE_APP_VERSION=$VITE_APP_VERSION
ENV SENTRY_AUTH_TOKEN=$SENTRY_AUTH_TOKEN

COPY package*.json ./
# The lockfile includes native bindings for both Windows and Linux.
RUN (npm ci --prefer-offline --no-audit --no-fund || npm install --prefer-offline --no-audit --no-fund)

COPY . .
RUN npm run build

# ---- Dependencies stage ----
FROM node:22-bookworm-slim AS dependencies

WORKDIR /app

COPY package*.json ./
RUN (npm ci --prefer-offline --no-audit --no-fund --omit=dev || npm install --prefer-offline --no-audit --no-fund --omit=dev) && npm cache clean --force

# ---- Production stage ----
# Debian, not Alpine: the local embedding model's runtime (onnxruntime) has no musl build.
FROM node:22-bookworm-slim AS app

# Install dumb-init for proper signal handling
RUN apt-get update && apt-get install -y --no-install-recommends dumb-init ca-certificates && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs nodejs

WORKDIR /app

# Copy production dependencies
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/package*.json ./

# Copy built application artifacts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/app.js ./app.js
COPY --from=builder /app/server.js ./server.js
COPY --from=builder /app/config.js ./config.js
COPY --from=builder /app/database ./database
COPY --from=builder /app/cache ./cache
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/server ./server
# Gold fixtures are read by the nightly quality-eval schedulers in the worker
COPY --from=builder /app/tests/fixtures ./tests/fixtures
# Eval harnesses for release gates / SSH verify (offline policy, agent quality, search)
COPY --from=builder /app/scripts ./scripts
# Verification gates run against the live database after deploy (topic reachability)
COPY --from=builder /app/tools ./tools
# Topic mentor drafts and synopses for clinical curriculum ingestion
COPY --from=builder /app/topic-drafts ./topic-drafts

# Bake the embedding model into the image, so the running server downloads nothing
ENV EMBEDDING_MODEL_DIR=/app/models
RUN node server/scripts/fetchEmbeddingModel.js

# Fix ownership
RUN chown -R nodejs:nodejs /app

# Create data directory (fallback for SQLite or file uploads)
RUN mkdir -p /app/data /app/logs && chown -R nodejs:nodejs /app/data /app/logs

# Switch to non-root user
USER nodejs

# Environment defaults — overridden by docker-compose environment block
ENV NODE_ENV=production
ENV PORT=3002
ENV DEV_DISABLE_AUTH=false
# Deployed commit SHA, stamped at image build time via compose build arg
# (deploy.sh exports GIT_SHA from the checked-out repo before compose up).
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

# Health check (web role on :3002; worker overrides in compose)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.WORKER_HEALTH_PORT||process.env.PORT||3002;require('http').get('http://127.0.0.1:'+p+'/health',r=>{process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"

EXPOSE 3002

# Use dumb-init for proper signal handling
ENTRYPOINT ["dumb-init", "--"]

# Default: web server (worker overrides CMD via docker-compose)
CMD ["node", "server.js"]
