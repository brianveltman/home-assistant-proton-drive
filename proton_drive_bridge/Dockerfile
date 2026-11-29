ARG BUILD_FROM=oven/bun:1-alpine
FROM ${BUILD_FROM}

WORKDIR /app

# Install dependencies first so source changes do not invalidate this layer.
COPY app/package.json app/bun.lock app/bunfig.toml ./
COPY app/patches ./patches
COPY app/vendor ./vendor
RUN bun install --frozen-lockfile --production

COPY app/tsconfig.json ./
COPY app/src ./src

ENV BRIDGE_DATA_DIR=/data \
    BRIDGE_PORT=8099 \
    BRIDGE_HOST=0.0.0.0

EXPOSE 8099
VOLUME ["/data"]

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8099/api/v1/health || exit 1

CMD ["bun", "run", "src/main.ts"]
