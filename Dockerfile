FROM node:20-slim

# Install dependencies
RUN apt-get update && apt-get install -y \
    curl wget unzip ca-certificates sqlite3 openssl \
    && rm -rf /var/lib/apt/lists/*

# Install Xray-core (TLS-based protocols: VLESS, VMess, Trojan, Shadowsocks, Reality, WS, gRPC)
ARG XRAY_VERSION=v25.1.30
RUN wget -qO /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip" && \
    unzip /tmp/xray.zip -d /usr/local/bin/ xray && \
    chmod +x /usr/local/bin/xray && \
    rm /tmp/xray.zip

# Install sing-box (QUIC-based protocols: Hysteria2, TUIC, WireGuard)
ARG SINGBOX_VERSION=v1.11.3
RUN wget -qO /tmp/singbox.tar.gz "https://github.com/SagerNet/sing-box/releases/download/${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-amd64.tar.gz" && \
    tar -xzf /tmp/singbox.tar.gz -C /tmp/ && \
    cp /tmp/sing-box-${SINGBOX_VERSION}-linux-amd64/sing-box /usr/local/bin/ && \
    chmod +x /usr/local/bin/sing-box && \
    rm -rf /tmp/singbox*

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY src/ ./src/

RUN mkdir -p /app/data

# Expose ports:
# 443   = VLESS+TLS, VMess+TLS, Trojan+TLS
# 444   = VLESS+gRPC
# 445   = VLESS+WS, VMess+WS
# 446   = Trojan+TLS
# 447   = Trojan+WS
# 8443  = VLESS+Reality
# 8388  = TUIC v5
# 8389  = Shadowsocks
# 8390  = Shadowsocks 2022
# 51820 = WireGuard (UDP)
# 8080  = Management API
EXPOSE 443 444 445 446 447 8443 8388 8389 8390 51820/udp 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -f http://localhost:8080/api/health || exit 1

CMD ["sh", "-c", "node src/server.js"]
