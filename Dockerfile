# syntax=docker/dockerfile:1.7

# Stage 1: Install dependencies & build Vite production bundle
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

# Stage 2: Minimal non-root Node.js 22 production runtime (shared by API & Worker)
FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV MERIDIAN_STORAGE_DIR=/app/data/documents

RUN groupadd -r meridian && useradd -r -g meridian meridian

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/worker.ts ./worker.ts
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/src ./src
COPY --from=builder /app/db/migrations ./db/migrations

RUN mkdir -p /app/data/documents/.tmp && chown -R meridian:meridian /app
USER meridian

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.ts"]
