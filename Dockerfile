# [GrayjayWeb] Self-hosted Grayjay server + PWA in one container.
#
# Prebuilt images: ghcr.io/mitchellcairns/grayjayweb (linux/amd64, linux/arm64), built by .github/workflows/docker.yml.
# To build yourself (Git LFS required):
#   docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
#
# Data (plugins, subscriptions, history, paired devices) lives in /data — mount a volume there.
# Plugin sign-in (e.g. YouTube) uses the bundled Chromium, streamed to your phone.

# ---------- 1. PWA ----------
# Build stages run on the builder's own architecture (fast); only the runtime stage is per target platform.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS web
WORKDIR /src/Grayjay.Web.App
COPY Grayjay.Web.App/package.json Grayjay.Web.App/package-lock.json ./
RUN npm ci
COPY Grayjay.Web.App/ ./
RUN npm run build

# ---------- 2. Server (self-contained .NET publish) ----------
# Only the .NET projects are copied here (never Grayjay.Web.App), so a web-app-only change leaves this whole stage
# cached; the PWA is added in the final stage instead.
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:8.0-bookworm-slim AS server
ARG TARGETARCH
WORKDIR /src

# NuGet restore as its own layer: reruns only when a project file changes.
COPY Grayjay.Web.Host/Grayjay.Web.Host.csproj Grayjay.Web.Host/
COPY Grayjay.ClientServer/Grayjay.ClientServer.csproj Grayjay.ClientServer/
COPY Grayjay.Engine/Grayjay.Engine/Grayjay.Engine.csproj Grayjay.Engine/Grayjay.Engine/
COPY SyncServer/SyncClient/SyncClient.csproj SyncServer/SyncClient/
COPY SyncServer/SyncShared/SyncShared.csproj SyncServer/SyncShared/
COPY JustCef/cs/JustCef.csproj JustCef/cs/
COPY FUTO.MDNS/FUTO.MDNS/FUTO.MDNS.csproj FUTO.MDNS/FUTO.MDNS/
RUN RID=$([ "$TARGETARCH" = "arm64" ] && echo linux-arm64 || echo linux-x64) \
 && dotnet restore Grayjay.Web.Host/Grayjay.Web.Host.csproj -r $RID -p:JustCefSkipRuntimeDownload=true

COPY Grayjay.Web.Host/ Grayjay.Web.Host/
COPY Grayjay.ClientServer/ Grayjay.ClientServer/
COPY Grayjay.Engine/ Grayjay.Engine/
COPY SyncServer/ SyncServer/
COPY JustCef/ JustCef/
COPY FUTO.MDNS/ FUTO.MDNS/
COPY LICENSE.md ./
RUN RID=$([ "$TARGETARCH" = "arm64" ] && echo linux-arm64 || echo linux-x64) \
 && if head -c 200 "Grayjay.ClientServer/deps/$RID/ffmpeg" | grep -q "git-lfs"; then \
      echo "ERROR: Grayjay.ClientServer/deps/$RID holds Git LFS pointer files, not the real binaries." >&2; \
      echo "Run: git lfs install && git lfs pull --include \"Grayjay.ClientServer/deps/$RID/**\"   then build again." >&2; \
      exit 1; \
    fi \
 && dotnet publish Grayjay.Web.Host/Grayjay.Web.Host.csproj -c Release -r $RID --self-contained true -p:JustCefSkipRuntimeDownload=true -o /out \
 && test -f /out/GrayjayWebServer \
 && chmod 755 /out/ffmpeg \
 && cp LICENSE.md /out/LICENSE.md

# ---------- 3. Runtime ----------
FROM mcr.microsoft.com/dotnet/runtime-deps:8.0-bookworm-slim
# Chromium + fonts for the remote login browser; tini reaps Chromium's child processes; curl for the health check.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-core fonts-noto-color-emoji ca-certificates tini curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 grayjay \
 && mkdir -p /data && chown grayjay:grayjay /data

COPY --from=server --chown=grayjay:grayjay /out /opt/grayjay
# Last, so a web-app-only update is just this small layer.
COPY --from=web --chown=grayjay:grayjay /src/Grayjay.Web.App/dist /opt/grayjay/app

ENV GRAYJAY_DATA_DIR=/data \
    GRAYJAY_PORT=11338 \
    GRAYJAY_BIND=0.0.0.0 \
    GRAYJAY_CHROME_PATH=/usr/bin/chromium \
    GRAYJAY_REMOTE_BROWSER_NO_SANDBOX=1 \
    DOTNET_gcServer=0

USER grayjay
WORKDIR /opt/grayjay
VOLUME ["/data"]
# 11338: web app + API.  12315: Grayjay Sync (direct connections from your Grayjay apps on the same network/VPN).
EXPOSE 11338 12315

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${GRAYJAY_PORT}/auth/Status" > /dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/grayjay/GrayjayWebServer"]
