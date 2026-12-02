# syntax=docker/dockerfile:1

# Build from the repository root:
#   docker build -f mediasoupServer/Dockerfile -t speakeasy-mediasoup-server .

ARG NODE_VERSION=24.22.3

FROM node:${NODE_VERSION}-bookworm AS build

WORKDIR /build/mediasoupServer

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    g++ \
    git \
    make \
    ninja-build \
    pkg-config \
    python3 \
    python3-pip \
  && rm -rf /var/lib/apt/lists/*

COPY mediasoupServer/package.json mediasoupServer/package-lock.json ./
COPY mediasoupServer/npmrc ./.npmrc
COPY mediasoupServer/scripts/installPatchedMediasoupWorker.mjs ./scripts/installPatchedMediasoupWorker.mjs
COPY mediasoupServer/lib/mediasoup/mediasoupWorkerBuildAuthority.cjs ./lib/mediasoup/mediasoupWorkerBuildAuthority.cjs
COPY mediasoupServer/patches/mediasoup-3.26.0-manifest.json mediasoupServer/patches/mediasoup-3.26.0-speakeasy.patch ./patches/

RUN npm ci --omit=dev \
  && npm cache clean --force

COPY mediasoupServer/ ./

FROM node:${NODE_VERSION}-bookworm-slim AS runtime

LABEL org.opencontainers.image.licenses="LicenseRef-Speakeasy-Source-Available-1.0"

WORKDIR /app

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    certbot \
    curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /build/mediasoupServer /app/mediasoupServer

COPY index.html LICENSE THIRD_PARTY_NOTICES.md ./
COPY assets ./assets
COPY js ./js
COPY shared ./shared
COPY stylesheets ./stylesheets
COPY vendor ./vendor
COPY scripts/self-host ./scripts/self-host
COPY scripts/runtime/windowsPath.js ./scripts/runtime/windowsPath.js
COPY installer/self-host/linux/install-docker.sh ./install-docker.sh
ARG PACKAGE_UPDATE_PROFILE
RUN node -e "const profile = process.env.PACKAGE_UPDATE_PROFILE ? JSON.parse(process.env.PACKAGE_UPDATE_PROFILE) : { packageKind: 'docker-image', packageVersion: require('./mediasoupServer/package.json').version, updateFeedUrl: null, trustDocument: null }; require('node:fs').writeFileSync('package-manifest.json', JSON.stringify(profile))"

RUN install -d -o node -g node \
  /app/data \
  /app/mediasoupServer/data \
  /app/mediasoupServer/certs \
  /app/mediasoupServer/public/downloads \
  /app/mediasoupServer/public/updates \
  /app/mediasoupServer/public/uploads

ENV NODE_ENV=production \
  SPEAKEASY_HOME=/app/data \
  ADMIN_CREDENTIALS_FILE=/app/data/first-admin.txt \
  ENVIRONMENT=Production \
  FASTIFY_LISTEN_PORT=8443 \
  SELFHOST_PUBLIC_HTTPS_PORT=8443 \
  SELFHOST_TLS_CHALLENGE_TYPE=dns-01 \
  USE_INTERNAL_TLS=true \
  HEALTHCHECK_SCHEME=https \
  DB_TYPE=sqlite \
  SQLITE_PATH=/app/mediasoupServer/data/speakeasy.sqlite \
  HTTPS_CERT_FULLCHAIN=/app/mediasoupServer/certs/fullchain.pem \
  HTTPS_CERT_PRIVKEY=/app/mediasoupServer/certs/privkey.pem \
  MEDIASOUP_LISTEN_IP=0.0.0.0 \
  MEDIASOUP_ANNOUNCED_IP=127.0.0.1 \
  MEDIASOUP_WEBRTC_PORT=44444 \
  MEDIASOUP_NUM_WORKERS=1

EXPOSE 8443/tcp \
  44444/tcp \
  44444/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -kfsS "${HEALTHCHECK_SCHEME}://127.0.0.1:${FASTIFY_LISTEN_PORT}/health" >/dev/null || exit 1

WORKDIR /app/mediasoupServer
USER node
STOPSIGNAL SIGTERM

CMD ["node", "server.js"]
