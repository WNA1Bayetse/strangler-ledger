# Multi-stage, non-root production container for StranglerLedger API & Worker

FROM node:22.12-alpine3.20 AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22.12-alpine3.20 AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY migrations ./migrations
COPY config ./config
COPY apps/operator-ui/public ./apps/operator-ui/public

USER appuser

FROM runtime AS api
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/api/server.js"]

FROM runtime AS worker
CMD ["node", "dist/worker/outbox-worker.js"]
