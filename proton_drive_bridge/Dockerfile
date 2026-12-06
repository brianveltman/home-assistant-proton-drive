# Bun pinned by version and digest, so every build runs the same runtime with
# the same compiled-in TLS root certificates. Dependabot proposes updates, and
# CI tests with the version on this line. Keep the base image here, not in a
# build.yaml: Supervisor's build_from cannot hold a digest, and Dependabot
# cannot read build.yaml or a FROM line that uses a build argument.
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b

LABEL org.opencontainers.image.title="Proton Drive Bridge" \
      org.opencontainers.image.description="Integrates Proton Drive with Home Assistant using the official Proton Drive SDK" \
      org.opencontainers.image.source="https://github.com/brianveltman/home-assistant-proton-drive" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# Install dependencies first so source changes do not invalidate this layer.
COPY app/package.json app/bun.lock app/bunfig.toml ./
COPY app/patches ./patches
COPY app/vendor ./vendor
RUN bun install --frozen-lockfile --production

COPY app/tsconfig.json ./
COPY app/src ./src

# Which build this is, for the version the bridge reports in its log, on
# /api/v1/health and to Proton (app/src/config.ts): the GitHub repository as
# owner/name, the version the build is published as (1.2.3 for a release,
# 1.2.3-beta.4 for a beta) and the commit. The release workflow
# (.github/workflows/release.yml) passes them. A build without a version, such
# as Supervisor building a local copy of the app, reports the version in the
# source and the beta channel. Declared after `bun install`, so a new commit
# does not invalidate the dependency layer.
ARG BRIDGE_BUILD_REPOSITORY
ARG BRIDGE_BUILD_VERSION
ARG BRIDGE_BUILD_COMMIT

ENV BRIDGE_DATA_DIR=/data \
    BRIDGE_PORT=8099 \
    BRIDGE_HOST=0.0.0.0 \
    BRIDGE_BUILD_REPOSITORY=${BRIDGE_BUILD_REPOSITORY} \
    BRIDGE_BUILD_VERSION=${BRIDGE_BUILD_VERSION} \
    BRIDGE_BUILD_COMMIT=${BRIDGE_BUILD_COMMIT}

EXPOSE 8099
VOLUME ["/data"]

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8099/api/v1/health || exit 1

CMD ["bun", "run", "src/main.ts"]
