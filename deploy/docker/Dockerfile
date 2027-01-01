# syntax=docker/dockerfile:1
# Ditero production image: builds the web bundle and serves it same-origin
# with the Elysia API from a single Bun runtime. Build context is the repo root
# (build with `context: .`); this file lives at deploy/docker/Dockerfile.

ARG RUNTIME_IMAGE=oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0
ARG RUNTIME_VARIANT=alpine

# --- build stage: install deps + build the web bundle -----------------------
FROM ${RUNTIME_IMAGE} AS build
WORKDIR /app

# Deps first for layer caching.
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile

# App sources.
COPY . .

# The bundle carries no deployment addresses: the web client fetches the
# zero-cache URL from /api/config at startup, so one image serves any hostname.
RUN bunx vite build

FROM ${RUNTIME_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production --omit=optional --omit=peer

FROM rocicorp/zero:1.11.1@sha256:b27fe690d5873e97daf330bb883a2636688cbc65fe6d00a6c567c4cab28a26ba AS zero-base

# Keep upstream's PostgreSQL patch, but rebuild its dependency tree
# from the reviewed lock so the vulnerable packages are actually replaced.
FROM node:22.23.3-alpine3.24@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402 AS zero-node

FROM zero-node AS zero-deps
RUN corepack enable && corepack prepare pnpm@11.11.0 --activate
WORKDIR /opt/zero-deps
COPY deploy/docker/zero-runtime/package.json deploy/docker/zero-runtime/pnpm-lock.yaml deploy/docker/zero-runtime/pnpm-workspace.yaml ./
COPY deploy/docker/zero-runtime/patches ./patches
RUN pnpm install --prod --frozen-lockfile
COPY deploy/docker/zero-runtime/verify.mjs ./

# Rebuild the exact backup sources Zero ships, preserving both backup formats.
FROM golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868 AS litestream-build
RUN apk add --no-cache build-base
ENV GOTOOLCHAIN=local
WORKDIR /src

FROM litestream-build AS litestream-legacy
ADD --checksum=sha256:63ada2afdc619a102d0abf97dd75eaf16765e51c840cf57217bb49f30bd50936 https://codeload.github.com/rocicorp/litestream/tar.gz/f82952e1b377d94199b0979081a5679dad1e0f3d /tmp/source.tar.gz
RUN tar -xzf /tmp/source.tar.gz --strip-components=1 -C /src
COPY deploy/docker/zero-runtime/litestream/legacy/go.mod deploy/docker/zero-runtime/litestream/legacy/go.sum ./
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg \
    go build -mod=readonly -trimpath -ldflags "-s -w -X main.Version=v0.3.13-zero.11-ditero.3 -extldflags '-static'" \
    -tags osusergo,netgo,sqlite_omit_load_extension -o /out/litestream ./cmd/litestream

FROM litestream-build AS litestream-v5
ADD --checksum=sha256:6775727e2bbf08d4be247365d796128e380f755b8a1f777629c6408825bd58a2 https://codeload.github.com/rocicorp/litestream/tar.gz/f4438c26c2d800fa7f2b952ab7b0e11232c194a9 /tmp/source.tar.gz
RUN tar -xzf /tmp/source.tar.gz --strip-components=1 -C /src
COPY deploy/docker/zero-runtime/litestream/v5/go.mod deploy/docker/zero-runtime/litestream/v5/go.sum ./
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg \
    go build -mod=readonly -trimpath -ldflags "-s -w -X main.Version=v0.5.18-zero.16-ditero.3 -extldflags '-static'" \
    -tags osusergo,netgo,sqlite_omit_load_extension -o /out/litestream-v5 ./cmd/litestream

FROM alpine:3.24.2@sha256:294b683cb724975bec92580e1e685676bd4b50bda910ddb8c51d4cabeaec77e6 AS zero-runtime
RUN apk add --no-cache 'ca-certificates=20261020-r0' 'curl=8.23.0-r0' 'brotli-libs=1.2.1-r0' \
		'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'zlib=1.4-r0' 'libstdc++=15.2.0-r5' 'readline=8.3.3-r1' \
		'musl=1.2.6-r5' 'musl-utils=1.2.6-r5' \
		'busybox=1.37.0-r35' 'busybox-binsh=1.37.0-r35' 'ssl_client=1.37.0-r35'
COPY --from=zero-node /usr/local/bin/node /usr/local/bin/node
COPY --from=litestream-legacy /out/litestream /usr/local/bin/litestream
COPY --from=litestream-v5 /out/litestream-v5 /usr/local/bin/litestream-v5
COPY --from=zero-base /etc/litestream.yml /etc/litestream.yml
COPY --from=zero-base /etc/litestream-v5.yml /etc/litestream-v5.yml
COPY --from=zero-deps /opt/zero-deps /opt/app
WORKDIR /opt/app
ENV PATH="/opt/app/node_modules/.bin:${PATH}" \
    ZERO_IN_CONTAINER=1 \
    ZERO_LITESTREAM_CONFIG_PATH=/etc/litestream.yml \
    ZERO_LITESTREAM_CONFIG_PATH_V5=/etc/litestream-v5.yml \
    ZERO_LITESTREAM_EXECUTABLE=/usr/local/bin/litestream \
    ZERO_LITESTREAM_EXECUTABLE_V5=/usr/local/bin/litestream-v5 \
    ZERO_LOG_FORMAT=json \
    ZERO_SERVER_VERSION=1.11.1
RUN node verify.mjs
COPY --chmod=755 deploy/docker/secret-file.sh /usr/local/lib/ditero/secret-file.sh
COPY --chmod=644 deploy/docker/zero-database.mjs /usr/local/lib/ditero/zero-database.mjs
COPY --chmod=755 deploy/docker/zero-entrypoint.sh /usr/local/bin/ditero-zero-entrypoint
ENTRYPOINT ["/usr/local/bin/ditero-zero-entrypoint"]
CMD ["zero-cache"]

ARG DITERO_GIT_SHA=""
ARG DITERO_CHANNEL=""
LABEL org.opencontainers.image.title="Ditero zero-cache" \
      org.opencontainers.image.description="zero-cache for Ditero, with the Ditero secret-file entrypoint" \
      org.opencontainers.image.source="https://github.com/iuliandita/ditero" \
      org.opencontainers.image.url="https://github.com/iuliandita/ditero" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.revision="${DITERO_GIT_SHA}" \
      org.opencontainers.image.version="${DITERO_CHANNEL}" \
      ditero.channel="${DITERO_CHANNEL}"
ENV DITERO_GIT_SHA=${DITERO_GIT_SHA}

# --- runtime bases ----------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime-alpine
# Bump these pins when Alpine rolls a revision; missing versions fail the build.
RUN apk add --no-cache 'libcrypto3=3.5.10-r0' 'libssl3=3.5.10-r0' 'zlib=1.4-r0' \
		'musl=1.2.5-r14' 'musl-utils=1.2.5-r14' \
		'busybox=1.37.0-r24' 'busybox-binsh=1.37.0-r24' 'ssl_client=1.37.0-r24'
RUN mkdir -p /data/attachments && chown bun:bun /data/attachments

# Debian fallback: distroless is the only Debian base whose packages scan clean
# of unfixed HIGH/CRITICAL CVEs (debian:*-slim carries them in essential
# packages). It ships no shell, coreutils, or bun user, so stage the minimal
# extras from the glibc bun image: sh (dash) + cat cover everything
# entrypoint.sh/secret-file.sh invoke. Requires RUNTIME_IMAGE=oven/bun:*-slim
# when RUNTIME_VARIANT=debian.
FROM ${RUNTIME_IMAGE} AS debian-prep
RUN mkdir -p /rootfs/etc /rootfs/usr/bin /rootfs/usr/local/bin /rootfs/home/bun /rootfs/data/attachments \
	&& cp /etc/passwd /etc/group /rootfs/etc/ \
	&& cp /bin/sh /rootfs/usr/bin/sh \
	&& cp /bin/cat /rootfs/usr/bin/cat \
	&& cp /usr/local/bin/bun /rootfs/usr/local/bin/bun \
	&& chown 1000:1000 /rootfs/home/bun /rootfs/data/attachments

# gcr.io/distroless/base-debian13 (multi-arch index digest)
FROM gcr.io/distroless/base-debian13@sha256:f5e95195e998742ff590b7569bae479accce1226e51ae6c3118954030121cdcb AS runtime-debian
COPY --from=debian-prep /rootfs/ /

# --- runtime stage ----------------------------------------------------------
FROM runtime-${RUNTIME_VARIANT} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    API_PORT=3000 \
    SERVE_STATIC_DIR=/app/dist

# Built web + server sources + migrations + production dependencies.
COPY --from=prod-deps --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/dist ./dist
COPY --from=build --chown=bun:bun /app/src ./src
COPY --from=build --chown=bun:bun /app/apps/push-relay/src/contracts.ts /app/apps/push-relay/src/proof.ts ./apps/push-relay/src/
COPY --from=build --chown=bun:bun /app/drizzle ./drizzle
COPY --from=build --chown=bun:bun /app/package.json /app/bun.lock ./
COPY --chmod=755 --chown=bun:bun deploy/docker/entrypoint.sh ./entrypoint.sh
COPY --chown=bun:bun deploy/docker/secret-file.sh ./secret-file.sh

USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://localhost:3000/health'); if (!r.ok) process.exit(1)"]

# Run migrations, then start the server.
ENTRYPOINT ["./entrypoint.sh"]

# Without these the image inherits the base image's OCI labels, so asking a
# published image which commit it is answers with a bun revision. An empty
# value means the build passed none, which beats a confidently wrong one.
ARG DITERO_GIT_SHA=""
ARG DITERO_CHANNEL=""
LABEL org.opencontainers.image.title="Ditero" \
      org.opencontainers.image.description="Self-hosted, local-first, group-scale todo app" \
      org.opencontainers.image.source="https://github.com/iuliandita/ditero" \
      org.opencontainers.image.url="https://github.com/iuliandita/ditero" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.revision="${DITERO_GIT_SHA}" \
      org.opencontainers.image.version="${DITERO_CHANNEL}" \
      ditero.channel="${DITERO_CHANNEL}"
ENV DITERO_GIT_SHA=${DITERO_GIT_SHA}
