# Multi-stage production container for DukaanMitra-OS
# Stage 1: Build TypeScript Core Engine (Debian Bookworm glibc to match runtime)
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS core-builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY apps/core-engine/package*.json ./apps/core-engine/
COPY apps/core-engine/prisma ./apps/core-engine/prisma
RUN npm --prefix apps/core-engine ci
RUN npm --prefix apps/core-engine run prisma:generate
COPY apps/core-engine/tsconfig.json ./apps/core-engine/
COPY apps/core-engine/src ./apps/core-engine/src
RUN npm --prefix apps/core-engine run build

# Stage 2: Unified Production Runner (Node.js + Python 3.11 on Debian Bookworm glibc)
FROM python:3.11-slim-bookworm@sha256:ef56ae98435cc40d8a27020b0b32a9941515acd5840f0fba34858bb34dd362d1 AS runner
WORKDIR /app

# Install runtime dependencies (SQLite3, OpenSSL, curl for healthchecks)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    openssl \
    sqlite3 \
    && rm -rf /var/lib/apt/lists/*

# Copy verified Node.js runtime directly from the digest-pinned glibc builder stage
COPY --from=core-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=core-builder /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Install Python dependencies
COPY apps/ai-services/requirements.txt ./apps/ai-services/
RUN pip install --no-cache-dir -r ./apps/ai-services/requirements.txt

# Copy built artifacts and source code
COPY --from=core-builder /app/apps/core-engine/dist ./apps/core-engine/dist
COPY --from=core-builder /app/apps/core-engine/node_modules ./apps/core-engine/node_modules
COPY apps/core-engine/prisma ./apps/core-engine/prisma
COPY apps/core-engine/package.json ./apps/core-engine/
COPY apps/ai-services ./apps/ai-services
COPY packages/rbac-policy ./packages/rbac-policy
COPY scripts ./scripts
COPY package.json ./

# Create non-root user and initialize writable data directory
RUN groupadd --system --gid 1001 appuser \
    && useradd --system --uid 1001 --gid appuser --home-dir /app --shell /usr/sbin/nologin appuser \
    && mkdir -p /app/data /app/apps/ai-services/uploads \
    && chown -R appuser:appuser /app /app/data

ENV NODE_ENV=production
ENV PYTHONUNBUFFERED=1
ENV PORT=3000
ENV DUKAANMITRA_DB=/app/data/dukaanmitra.db

USER appuser

EXPOSE 3000 8000

CMD ["node", "scripts/start-production.js"]
