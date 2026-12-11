# syntax=docker/dockerfile:1
# The vgate server image: API + dashboard in one Bun process. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t vgate-server .
ARG BUN_IMAGE=oven/bun:1.4.4-alpine

# The dashboard: static files the server serves (its own package and bun.lock; skipped when absent).
FROM ${BUN_IMAGE} AS dashboard
WORKDIR /src
COPY packages/schema/ packages/schema/
COPY apps/server/openapi.yaml apps/server/openapi.yaml
COPY apps/dashboard/ apps/dashboard/
RUN mkdir -p /out/dashboard && \
    if [ -f apps/dashboard/package.json ]; then \
      cd apps/dashboard && bun install --frozen-lockfile && bun run build && cp -r dist/. /out/dashboard/; \
    fi

# The server: one Bun bundle (dist/server.js) with its migrations; no node_modules at runtime.
FROM ${BUN_IMAGE} AS server
WORKDIR /src
COPY apps/server/package.json apps/server/bun.lock apps/server/
RUN cd apps/server && bun install --frozen-lockfile
COPY packages/schema/ packages/schema/
COPY packages/verification/signing.ts packages/verification/audit-chain.ts packages/verification/
COPY apps/server/ apps/server/
RUN cd apps/server && bun run build

FROM ${BUN_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    VGATE_STORAGE=fs \
    VGATE_STORAGE_DIR=/data \
    VGATE_DASHBOARD_DIR=/app/dashboard \
    # The root filesystem is read-only in deploy/docker-compose.yml: no transpiler cache on disk.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
WORKDIR /app
COPY --from=server /src/apps/server/dist/ /app/dist/
COPY --from=dashboard /out/dashboard/ /app/dashboard/
RUN mkdir -p /data && chown bun:bun /data
USER bun
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["bun", "dist/server.js"]
