# OmniSNI VPN Server — PaaS-friendly Dockerfile
# Pure-JS Node app + two static binaries (Xray, sing-box).
# No native compilation needed (no python/make/g++ required).

FROM node:20-slim

# System deps: curl for healthcheck, wget/unzip for binary download,
# openssl for self-signed cert generation, ca-certificates for HTTPS.
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl wget unzip ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

# Xray-core (VLESS, VMess, Trojan, Shadowsocks, Reality, WS, gRPC)
ARG XRAY_VERSION=v25.1.30
RUN wget -qO /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip" \
    && unzip -o /tmp/xray.zip -d /usr/local/bin/ xray \
    && chmod +x /usr/local/bin/xray \
    && rm -f /tmp/xray.zip \
    && /usr/local/bin/xray version

# sing-box (Hysteria2, TUIC, WireGuard)
ARG SINGBOX_VERSION=v1.11.3
RUN wget -qO /tmp/sb.tar.gz "https://github.com/SagerNet/sing-box/releases/download/${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-amd64.tar.gz" \
    && tar -xzf /tmp/sb.tar.gz -C /tmp/ \
    && cp /tmp/sing-box-${SINGBOX_VERSION}-linux-amd64/sing-box /usr/local/bin/ \
    && chmod +x /usr/local/bin/sing-box \
    && rm -rf /tmp/singbox* /tmp/sb.tar.gz \
    && /usr/local/bin/sing-box version

WORKDIR /app

# Install deps FIRST (better layer caching)
COPY package.json ./
RUN npm install --production --no-audit --no-fund

# Copy source
COPY src/ ./src/

# Data directory (certs, keys, accounts.json, configs)
RUN mkdir -p /app/data

# Default environment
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

# Single HTTP port — what PaaS platforms route publicly
EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "src/server.js"]
