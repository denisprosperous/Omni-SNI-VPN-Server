#!/bin/bash
# ═══════════════════════════════════════════════════════════════════
# OmniSNI VPN Server — Automated Installer for Ubuntu Server
# ═══════════════════════════════════════════════════════════════════
#
# This script installs everything needed to run the OmniSNI VPN Server
# on a fresh Ubuntu Server (24.04 LTS or 26.04) in VirtualBox.
#
# It installs:
#   1. System dependencies (curl, wget, unzip, openssl, ufw, etc.)
#   2. Xray-core v25.1.30 (VLESS, VMess, Trojan, Shadowsocks, Reality)
#   3. sing-box v1.11.3 (Hysteria2, TUIC, WireGuard)
#   4. Node.js 20 LTS + npm
#   5. The OmniSNI VPN Server application
#   6. systemd services (auto-start on boot)
#   7. UFW firewall (opens VPN ports)
#   8. Self-signed TLS certificate
#
# Usage:
#   chmod +x install.sh
#   sudo ./install.sh
#
# After installation:
#   - Management API: http://YOUR-VM-IP:3000/api/health
#   - Admin token: set via ADMIN_TOKEN env var (default: omnisni-admin-change-me)
#   - Config files: /opt/omnisni-vpn/data/
# ═══════════════════════════════════════════════════════════════════

set -e  # exit on any error

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}╔══════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║  OmniSNI VPN Server — Automated Installer                    ║${NC}"
echo -e "${BLUE}║  for Ubuntu Server (VirtualBox)                              ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════════════════════╝${NC}"
echo ""

# Check root
if [ "$EUID" -ne 0 ]; then
  echo -e "${RED}✗ Please run as root: sudo ./install.sh${NC}"
  exit 1
fi

# Check Ubuntu
if ! grep -q "Ubuntu" /etc/os-release 2>/dev/null; then
  echo -e "${YELLOW}⚠ This script is designed for Ubuntu. You're using:$(cat /etc/os-release | grep PRETTY_NAME)${NC}"
  echo -e "${YELLOW}  Continuing anyway...${NC}"
  echo ""
fi

INSTALL_DIR="/opt/omnisni-vpn"
XRAY_VERSION="v25.1.30"
SINGBOX_VERSION="v1.11.3"
NODE_VERSION="20"

# ─── Step 1: System dependencies ─────────────────────────────────
echo -e "${GREEN}[1/8] Installing system dependencies...${NC}"
apt-get update -qq
apt-get install -y -qq \
  curl wget unzip ca-certificates openssl \
  ufw git build-essential python3 \
  > /dev/null 2>&1
echo -e "${GREEN}  ✓ System dependencies installed${NC}"

# ─── Step 2: Install Xray-core ────────────────────────────────────
echo -e "${GREEN}[2/8] Installing Xray-core ${XRAY_VERSION}...${NC}"
ARCH=$(uname -m)
case "$ARCH" in
  x86_64)  XRAY_ARCH="linux-64" ;;
  aarch64) XRAY_ARCH="linux-arm64-v8a" ;;
  *)       echo -e "${RED}✗ Unsupported architecture: $ARCH${NC}"; exit 1 ;;
esac

wget -qO /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-${XRAY_ARCH}.zip"
unzip -o /tmp/xray.zip -d /usr/local/bin/ xray > /dev/null
chmod +x /usr/local/bin/xray
rm -f /tmp/xray.zip
echo -e "${GREEN}  ✓ Xray-core installed: $(/usr/local/bin/xray version | head -1)${NC}"

# ─── Step 3: Install sing-box ─────────────────────────────────────
echo -e "${GREEN}[3/8] Installing sing-box ${SINGBOX_VERSION}...${NC}"
case "$ARCH" in
  x86_64)  SB_ARCH="linux-amd64" ;;
  aarch64) SB_ARCH="linux-arm64" ;;
esac

wget -qO /tmp/singbox.tar.gz "https://github.com/SagerNet/sing-box/releases/download/${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-${SB_ARCH}.tar.gz"
tar -xzf /tmp/singbox.tar.gz -C /tmp/
cp /tmp/sing-box-${SINGBOX_VERSION}-${SB_ARCH}/sing-box /usr/local/bin/
chmod +x /usr/local/bin/sing-box
rm -rf /tmp/singbox* /tmp/sing-box*
echo -e "${GREEN}  ✓ sing-box installed: $(/usr/local/bin/sing-box version | head -1)${NC}"

# ─── Step 4: Install Node.js ──────────────────────────────────────
echo -e "${GREEN}[4/8] Installing Node.js ${NODE_VERSION} LTS...${NC}"
curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | bash - > /dev/null 2>&1
apt-get install -y -qq nodejs > /dev/null 2>&1
echo -e "${GREEN}  ✓ Node.js installed: $(node --version)${NC}"
echo -e "${GREEN}  ✓ npm installed: $(npm --version)${NC}"

# ─── Step 5: Clone OmniSNI VPN Server ────────────────────────────
echo -e "${GREEN}[5/8] Installing OmniSNI VPN Server...${NC}"
mkdir -p "$INSTALL_DIR"

# Clone the repo (or copy if we're already in it)
if [ -d "$(dirname "$0")/src" ]; then
  # Running from the repo itself — copy local files
  cp -r "$(dirname "$0")/.."/*.json "$INSTALL_DIR/" 2>/dev/null || true
  cp -r "$(dirname "$0")/../src" "$INSTALL_DIR/"
  cp "$(dirname "$0")/../Dockerfile" "$INSTALL_DIR/" 2>/dev/null || true
else
  # Clone from GitHub
  git clone --depth 1 https://github.com/denisprosperous/Omni-SNI-VPN-Server.git /tmp/omnisni-vpn-src
  cp -r /tmp/omnisni-vpn-src/src "$INSTALL_DIR/"
  cp /tmp/omnisni-vpn-src/package.json "$INSTALL_DIR/"
  rm -rf /tmp/omnisni-vpn-src
fi

# Install Node.js dependencies
cd "$INSTALL_DIR"
npm install --production --no-audit --no-fund 2>&1 | tail -1

# Create data directory
mkdir -p "$INSTALL_DIR/data"

echo -e "${GREEN}  ✓ OmniSNI VPN Server installed at ${INSTALL_DIR}${NC}"

# ─── Step 6: Generate self-signed TLS certificate ─────────────────
echo -e "${GREEN}[6/8] Generating TLS certificate...${NC}"
cd "$INSTALL_DIR/data"
if [ ! -f cert.pem ]; then
  openssl req -x509 -newkey rsa:2048 \
    -keyout key.pem -out cert.pem \
    -days 3650 -nodes \
    -subj "/CN=free.facebook.com" \
    > /dev/null 2>&1
  echo -e "${GREEN}  ✓ Self-signed TLS certificate generated (valid 10 years)${NC}"
else
  echo -e "${YELLOW}  ⚠ TLS certificate already exists — skipping${NC}"
fi

# ─── Step 7: Configure firewall ───────────────────────────────────
echo -e "${GREEN}[7/8] Configuring firewall (UFW)...${NC}"

# Allow SSH (don't lock yourself out!)
ufw allow 22/tcp > /dev/null 2>&1

# Allow management API
ufw allow 3000/tcp > /dev/null 2>&1

# Allow VPN protocols (all 25 config flavors)
ufw allow 443/tcp     > /dev/null 2>&1  # VLESS+TLS, VMess+TLS
ufw allow 444/tcp     > /dev/null 2>&1  # VLESS+gRPC
ufw allow 445/tcp     > /dev/null 2>&1  # VLESS+WS, VMess+WS
ufw allow 446/tcp     > /dev/null 2>&1  # Trojan+TLS
ufw allow 447/tcp     > /dev/null 2>&1  # Trojan+WS
ufw allow 2053/tcp    > /dev/null 2>&1  # VMess+TLS (alt)
ufw allow 2096/tcp    > /dev/null 2>&1  # VMess+WS (alt)
ufw allow 8443/tcp    > /dev/null 2>&1  # VLESS+Reality
ufw allow 8388/udp    > /dev/null 2>&1  # TUIC v5
ufw allow 8389/tcp    > /dev/null 2>&1  # Shadowsocks
ufw allow 8390/tcp    > /dev/null 2>&1  # Shadowsocks 2022
ufw allow 8444/udp    > /dev/null 2>&1  # Hysteria2
ufw allow 51820/udp   > /dev/null 2>&1  # WireGuard

# Enable firewall (with force to skip "may disrupt SSH" prompt)
echo "y" | ufw enable > /dev/null 2>&1
echo -e "${GREEN}  ✓ Firewall configured — VPN ports opened${NC}"

# ─── Step 8: Create systemd service ───────────────────────────────
echo -e "${GREEN}[8/8] Creating systemd service...${NC}"

# Generate a secure admin token if not set
ADMIN_TOKEN=$(openssl rand -hex 32)

cat > /etc/systemd/system/omnisni-vpn.service << EOF
[Unit]
Description=OmniSNI VPN Server
After=network.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=API_PORT=3000
Environment=ADMIN_TOKEN=${ADMIN_TOKEN}
Environment=SERVER_HOST=auto
Environment=VPN_PORT=443
Environment=REALITY_SNI=www.microsoft.com

# Logging
StandardOutput=journal
StandardError=journal
SyslogIdentifier=omnisni-vpn

# Security (optional but recommended)
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${INSTALL_DIR}/data
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable omnisni-vpn
systemctl start omnisni-vpn

sleep 3

# Check if it's running
if systemctl is-active --quiet omnisni-vpn; then
  echo -e "${GREEN}  ✓ OmniSNI VPN Server is running${NC}"
else
  echo -e "${RED}  ✗ Service failed to start. Check logs:${NC}"
  journalctl -u omnisni-vpn -n 20 --no-pager
  exit 1
fi

# ─── Get the VM's IP address ──────────────────────────────────────
VM_IP=$(hostname -I | awk '{print $1}')

# ─── Print summary ────────────────────────────────────────────────
echo ""
echo -e "${BLUE}╔══════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║  ✅ Installation Complete!                                   ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${GREEN}── Server Details ──${NC}"
echo -e "  VM IP Address:  ${YELLOW}${VM_IP}${NC}"
echo -e "  Management API: ${YELLOW}http://${VM_IP}:3000/api/health${NC}"
echo -e "  Admin Token:    ${YELLOW}${ADMIN_TOKEN}${NC}"
echo ""
echo -e "${GREEN}── VPN Ports Opened ──${NC}"
echo -e "  ${YELLOW}443${NC}/tcp   — VLESS+TLS, VMess+TLS"
echo -e "  ${YELLOW}444${NC}/tcp   — VLESS+gRPC"
echo -e "  ${YELLOW}445${NC}/tcp   — VLESS+WS, VMess+WS"
echo -e "  ${YELLOW}446${NC}/tcp   — Trojan+TLS"
echo -e "  ${YELLOW}447${NC}/tcp   — Trojan+WS"
echo -e "  ${YELLOW}2053${NC}/tcp  — VMess+TLS (alt)"
echo -e "  ${YELLOW}2096${NC}/tcp  — VMess+WS (alt)"
echo -e "  ${YELLOW}8443${NC}/tcp  — VLESS+Reality"
echo -e "  ${YELLOW}8388${NC}/udp  — TUIC v5"
echo -e "  ${YELLOW}8389${NC}/tcp  — Shadowsocks"
echo -e "  ${YELLOW}8390${NC}/tcp  — Shadowsocks 2022"
echo -e "  ${YELLOW}8444${NC}/udp  — Hysteria2"
echo -e "  ${YELLOW}51820${NC}/udp — WireGuard"
echo -e "  ${YELLOW}3000${NC}/tcp  — Management API"
echo ""
echo -e "${GREEN}── Management Commands ──${NC}"
echo -e "  Start:    ${YELLOW}sudo systemctl start omnisni-vpn${NC}"
echo -e "  Stop:     ${YELLOW}sudo systemctl stop omnisni-vpn${NC}"
echo -e "  Restart:  ${YELLOW}sudo systemctl restart omnisni-vpn${NC}"
echo -e "  Status:   ${YELLOW}sudo systemctl status omnisni-vpn${NC}"
echo -e "  Logs:     ${YELLOW}sudo journalctl -u omnisni-vpn -f${NC}"
echo ""
echo -e "${GREEN}── Next Steps ──${NC}"
echo -e "  1. Save the Admin Token above (you'll need it for the OmniSNI platform)"
echo -e "  2. Go to https://omni-sni.vercel.app → Settings → LLM API Keys"
echo -e "  3. Add this server to TUNNEL_SERVERS with IP=${VM_IP} and token=${ADMIN_TOKEN}"
echo -e "  4. Test: curl http://${VM_IP}:3000/api/health"
echo ""
echo -e "${YELLOW}⚠ IMPORTANT: Set up port forwarding on your router if you want${NC}"
echo -e "${YELLOW}  external access. Forward ports 443, 8443, 8388, 51820 to ${VM_IP}${NC}"
echo ""
