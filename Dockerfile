# ==============================================================================
# Stateless Multi-Target Dockerfile for DukaanMitra-OS Microservices
# ==============================================================================
# Build independent stateless service images using --target:
#   docker build --target core-engine       -t dukaanmitra-core-engine .
#   docker build --target ai-services       -t dukaanmitra-ai-services .
#   docker build --target whatsapp-gateway  -t dukaanmitra-whatsapp-gateway .
# Or build directly from apps/<service>/Dockerfile.

# ------------------------------------------------------------------------------
# Target 1: ai-services (FastAPI + Cloud SQL PostgreSQL + GCS + Redis)
# ------------------------------------------------------------------------------
FROM python:3.12-slim AS ai-services
WORKDIR /app/apps/ai-services

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    DUKAANMITRA_ENV=production \
    PORT=8000

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libpq5 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 appuser

COPY apps/ai-services/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r ./requirements.txt

COPY packages/rbac-policy /app/packages/rbac-policy
COPY apps/ai-services ./
USER appuser

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://localhost:${PORT}/api/health" || exit 1

CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT}"]

# ------------------------------------------------------------------------------
# Target 2: whatsapp-gateway (Express + Redis Session Store)
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS whatsapp-gateway-builder
WORKDIR /app
COPY apps/whatsapp-gateway/package*.json ./
RUN npm install
COPY apps/whatsapp-gateway/tsconfig.json ./
COPY apps/whatsapp-gateway/src ./src
RUN npm run build

FROM node:22-bookworm-slim AS whatsapp-gateway
WORKDIR /app
ENV NODE_ENV=production \
    PORT=2785

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY apps/whatsapp-gateway/package*.json ./
RUN npm install --omit=dev
COPY --from=whatsapp-gateway-builder /app/dist ./dist

USER node
EXPOSE 2785
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS "http://localhost:${PORT}/health" || exit 1

CMD ["node", "dist/gateway.js"]

# ------------------------------------------------------------------------------
# Target 3 (default): core-engine (Node.js + Prisma PostgreSQL + Bull Redis)
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS core-engine-builder
WORKDIR /app
COPY apps/core-engine/package*.json ./
RUN npm ci
COPY apps/core-engine/prisma ./prisma
RUN npx prisma generate
COPY apps/core-engine/tsconfig.json ./
COPY apps/core-engine/src ./src
RUN npm run build

FROM node:22-bookworm-slim AS core-engine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY apps/core-engine/package*.json ./
RUN npm ci --omit=dev
COPY apps/core-engine/prisma ./prisma
COPY --from=core-engine-builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=core-engine-builder /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=core-engine-builder /app/dist ./dist

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://localhost:${PORT}/health" || exit 1

CMD ["node", "dist/index.js"]
