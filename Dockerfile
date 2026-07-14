# syntax=docker/dockerfile:1.6
# OmniSNI VPN Server — PaaS-friendly Dockerfile
#
# Publicly exposed HTTP port: 8080 (management API + health check)
# VPN inbound ports (443, 444, 445, 446, 447, 8443, 8388, 8389, 8390, 51820/udp)
# are opened inside the container; on platforms that only route one HTTP port
# (Snapdeploy, Railway, Render free tier) the API still works and you can
# point OmniSNI at this host. On platforms with full TCP/UDP routing
# (fly.io, raw VPS) the VPN ports are reachable directly.

FROM node:20-slim

# ---- 1. System deps (curl kept for HEALTHCHECK; sqlite3 for debugging) ----
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl wget unzip ca-certificates sqlite3 openssl \
        && rm -rf /var/lib/apt/lists/*

# ---- 2. Xray-core (VLESS, VMess, Trojan, Shadowsocks, Reality, WS, gRPC) ----
ARG XRAY_VERSION=v25.1.30
RUN set -eux; \
    wget -qO /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip"; \
    unzip -o /tmp/xray.zip -d /usr/local/bin/ xray; \
    chmod +x /usr/local/bin/xray; \
    rm -f /tmp/xray.zip; \
    /usr/local/bin/xray version

# ---- 3. sing-box (Hysteria2, TUIC, WireGuard — QUIC/UDP protocols) ----
ARG SINGBOX_VERSION=v1.11.3
RUN set -eux; \
    wget -qO /tmp/singbox.tar.gz "https://github.com/SagerNet/sing-box/releases/download/${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-amd64.tar.gz"; \
    tar -xzf /tmp/singbox.tar.gz -C /tmp/; \
    cp /tmp/sing-box-${SINGBOX_VERSION}-linux-amd64/sing-box /usr/local/bin/; \
    chmod +x /usr/local/bin/sing-box; \
    rm -rf /tmp/singbox*; \
    /usr/local/bin/sing-box version

# ---- 4. App ----
WORKDIR /app

# Copy dependency manifest FIRST for better layer caching
COPY package.json ./
RUN npm install --production --no-audit --no-fund

# Copy source
COPY src/ ./src/

# Runtime data directory (certs, keys, sqlite db, xray/singbox configs)
RUN mkdir -p /app/data

# ---- 5. Default environment (override on the Snapdeploy dashboard) ----
ENV NODE_ENV=production \
    API_PORT=8080 \
    VPN_PORT=443 \
    ADMIN_TOKEN=omnisni-admin-change-me \
    REALITY_SNI=www.microsoft.com \
    SERVER_HOST=auto \
    HY2_PORT=8443 \
    TUIC_PORT=8388 \
    WG_PORT=51820 \
    GRPC_PORT=444 \
    WS_PORT=445

# ---- 6. Ports ----
# 8080 is the only port PaaS proxies publicly (HTTP → HTTPS at the edge).
# VPN ports are listed for self-host / fly.io / raw VPS where they ARE routable.
EXPOSE 8080

# ---- 7. Health check ----
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${API_PORT:-8080}/api/health || exit 1

# ---- 8. Start ----
CMD ["node", "src/server.js"]
