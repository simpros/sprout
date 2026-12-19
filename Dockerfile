FROM oven/bun:1.5.0 AS builder
ARG SPROUT_VERSION=0.9.1
ARG SPROUT_TELEMETRY_ENDPOINT=
ARG SPROUT_TELEMETRY_AUTH=
WORKDIR /app

COPY package.json bun.lock bunfig.toml turbo.json tsconfig.base.json tsconfig.json ./
COPY apps/server/package.json apps/server/
COPY apps/cli/package.json apps/cli/
COPY packages/preview-env/package.json packages/preview-env/
COPY packages/preview-db/package.json packages/preview-db/
COPY packages/api-client/package.json packages/api-client/

RUN bun install --frozen-lockfile

COPY apps/server apps/server
COPY apps/cli apps/cli
COPY packages/preview-env packages/preview-env
COPY packages/preview-db packages/preview-db
COPY packages/api-client packages/api-client

# Standalone CLI binary: distroless has no shell to run a wrapper script.
RUN bun build --compile \
  --define "SPROUT_CLI_VERSION=\"${SPROUT_VERSION}\"" \
  --outfile /usr/local/bin/sprout \
  ./apps/cli/src/index.ts \
  && chmod 755 /usr/local/bin/sprout \
  && mkdir -p /data

FROM oven/bun:1.5.0-distroless@sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2
ARG SPROUT_VERSION=0.9.1
ARG SPROUT_TELEMETRY_ENDPOINT=
ARG SPROUT_TELEMETRY_AUTH=
LABEL org.opencontainers.image.title="sprout"
LABEL org.opencontainers.image.description="CI-driven preview gateway (preview-db + app-deployment)"
LABEL org.opencontainers.image.version="${SPROUT_VERSION}"

WORKDIR /app/apps/server
COPY --from=builder /app /app
COPY --from=builder /usr/local/bin/sprout /usr/local/bin/sprout
COPY --from=builder /data /data

ENV SPROUT_STATE_DB_PATH=/data/sprout.db
ENV SPROUT_ADMIN_TOKEN_PATH=/data/admin-token
ENV SPROUT_TELEMETRY_ENDPOINT=${SPROUT_TELEMETRY_ENDPOINT}
ENV SPROUT_TELEMETRY_AUTH=${SPROUT_TELEMETRY_AUTH}
# Root UID preserves write access to /data volumes and the mounted Docker socket.
USER 0:0
ENTRYPOINT []
EXPOSE 7331
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 CMD ["/usr/local/bin/bun","-e","fetch('http://127.0.0.1:7331/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["/usr/local/bin/bun","run","start"]
