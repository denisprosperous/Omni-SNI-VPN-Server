FROM node:20-slim

# Install dependencies
RUN apt-get update && apt-get install -y \
    curl \
    wget \
    unzip \
    ca-certificates \
    sqlite3 \
    && rm -rf /var/lib/apt/lists/*

# Download and install Xray-core
ARG XRAY_VERSION=v25.1.30
RUN wget -qO /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip" && \
    unzip /tmp/xray.zip -d /usr/local/bin/ xray && \
    chmod +x /usr/local/bin/xray && \
    rm /tmp/xray.zip

# Create app directory
WORKDIR /app

# Copy package files
COPY package.json ./

# Install Node.js dependencies
RUN npm install --production

# Copy source
COPY src/ ./src/

# Create data directory
RUN mkdir -p /app/data

# Expose ports
# 443 = VPN server (Xray)
# 8080 = Management API
EXPOSE 443 8080

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -f http://localhost:8080/api/health || exit 1

# Start both Xray and the management API
CMD ["sh", "-c", "node src/server.js & /usr/local/bin/xray run -config /app/data/xray-config.json"]
