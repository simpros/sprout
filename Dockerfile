# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0 AS builder
ARG SPROUT_VERSION=0.9.1
WORKDIR /app

COPY package.json bun.lock bunfig.toml turbo.json tsconfig.base.json tsconfig.json .npmrc ./
COPY patches ./patches
COPY apps/server/package.json apps/server/
COPY apps/cli/package.json apps/cli/
COPY packages/preview-env/package.json packages/preview-env/
COPY packages/preview-db/package.json packages/preview-db/
COPY packages/api-client/package.json packages/api-client/

RUN --mount=type=secret,id=kit_npm_token,env=KIT_NPM_TOKEN \
  bun install --frozen-lockfile

COPY apps/server apps/server
COPY apps/cli apps/cli
COPY packages/preview-env packages/preview-env
COPY packages/preview-db packages/preview-db
COPY packages/api-client packages/api-client

RUN bun run --cwd apps/server compile

# Same compile recipe as the release assets; distroless ships bun, so the
# image CLI is a bundle that reuses it instead of embedding a second runtime.
RUN SPROUT_CLI_VERSION="${SPROUT_VERSION}" \
  bash ./apps/cli/scripts/compile-linux-assets.sh --image /usr/local/bin/sprout \
  && mkdir -p /data

FROM oven/bun:1.5.0-distroless@sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2
ARG SPROUT_VERSION=0.9.1
ARG SPROUT_TELEMETRY_ENDPOINT=
ARG SPROUT_TELEMETRY_AUTH=
LABEL org.opencontainers.image.title="sprout"
LABEL org.opencontainers.image.description="CI-driven preview gateway (preview-db + app-deployment)"
LABEL org.opencontainers.image.version="${SPROUT_VERSION}"

WORKDIR /app/apps/server
COPY --from=builder /app/package.json /app/package.json
COPY --from=builder /app/bun.lock /app/bun.lock
COPY --from=builder /app/bunfig.toml /app/bunfig.toml
COPY --from=builder /app/turbo.json /app/turbo.json
COPY --from=builder /app/tsconfig.base.json /app/tsconfig.base.json
COPY --from=builder /app/tsconfig.json /app/tsconfig.json
COPY --from=builder /app/apps/server/package.json /app/apps/server/package.json
COPY --from=builder /app/apps/server/bunfig.toml /app/apps/server/bunfig.toml
COPY --from=builder /app/apps/server/src /app/apps/server/src
COPY --from=builder /app/apps/server/dist /app/apps/server/dist
COPY --from=builder /app/apps/server/drizzle /app/apps/server/drizzle
COPY --from=builder /app/apps/server/node_modules /app/apps/server/node_modules
COPY --from=builder /app/packages/preview-env/package.json /app/packages/preview-env/package.json
COPY --from=builder /app/packages/preview-env/src /app/packages/preview-env/src
COPY --from=builder /app/packages/preview-db/package.json /app/packages/preview-db/package.json
COPY --from=builder /app/packages/preview-db/src /app/packages/preview-db/src
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /usr/local/bin/sprout /usr/local/bin/sprout
COPY --from=builder /data /data

ENV SPROUT_STATE_DB_PATH=/data/sprout.db
ENV SPROUT_ADMIN_TOKEN_PATH=/data/admin-token
ENV MIGRATIONS_DIR=/app/apps/server/drizzle
ENV SPROUT_TELEMETRY_ENDPOINT=${SPROUT_TELEMETRY_ENDPOINT}
ENV SPROUT_TELEMETRY_AUTH=${SPROUT_TELEMETRY_AUTH}
# Root UID preserves write access to /data volumes and the mounted Docker socket.
USER 0:0
ENTRYPOINT []
EXPOSE 7331
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 CMD ["/usr/local/bin/sprout","health"]
CMD ["/app/apps/server/dist/sprout-server"]
