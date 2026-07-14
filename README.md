# OmniSNI VPN Server

Self-hosted VPN server with auto-provisioning API. Deploy to any container platform (snapdeploy.dev, Railway, Fly.io, Koyeb, Docker, etc.)

## Features

- **Xray-core** engine — supports VLESS, VMess, Trojan, Shadowsocks, VLESS+Reality
- **Auto-provisioning API** — create/list/revoke VPN accounts via REST
- **Multi-protocol** — one server, all protocols
- **SNI injection** — embed zero-rated SNI hosts in client configs
- **Account management** — time-limited accounts (1 day, 1 week, 1 month, unlimited)
- **Health monitoring** — server stats, active connections, bandwidth tracking
- **Docker-ready** — one command deploy

## Quick Deploy

### Option 1: snapdeploy.dev (Recommended — Free)
1. Go to https://snapdeploy.dev/containers
2. Connect your GitHub account
3. Select repo: `denisprosperous/Omni-SNI-VPN-Server`
4. Deploy — the Dockerfile handles everything

### Option 2: Docker (Local/VPS)
```bash
docker build -t omnisni-vpn-server .
docker run -d --name vpn-server -p 443:443 -p 8080:8080 -v $(pwd)/data:/app/data omnisni-vpn-server
```

### Option 3: Docker Compose
```bash
docker-compose up -d
```

## API Endpoints

### Create Account
```bash
POST /api/accounts
{
  "plan": "week",          // day, week, month, unlimited
  "protocol": "vless",     // vless, vmess, trojan, shadowsocks, reality
  "sni": "free.facebook.com"  // zero-rated SNI host
}
```
Response:
```json
{
  "uuid": "9090b0b7-3b48-401e-a19a-3de508699630",
  "username": "omnisni-abc123",
  "password": "xyz789",
  "protocol": "vless",
  "server": "your-server-ip",
  "port": 443,
  "sni": "free.facebook.com",
  "expiresAt": "2025-07-18T00:00:00Z",
  "configs": {
    "v2ray": { "content": "...", "shareUrl": "vless://..." },
    "clash": { "content": "..." },
    "shadowsocks": { "content": "...", "shareUrl": "ss://..." }
  }
}
```

### List Accounts
```bash
GET /api/accounts
```

### Revoke Account
```bash
DELETE /api/accounts/:uuid
```

### Server Health
```bash
GET /api/health
```

### Generate Client Config
```bash
POST /api/config
{
  "uuid": "9090b0b7-...",
  "format": "v2ray",  // v2ray, clash, shadowsocks, trojan, sing-box
  "sni": "free.facebook.com"
}
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SERVER_HOST` | auto-detected | Server's public IP/hostname |
| `API_PORT` | 8080 | Management API port |
| `VPN_PORT` | 443 | VPN server port |
| `ADMIN_TOKEN` | random | API authentication token |
| `REALITY_SNI` | www.microsoft.com | Reality borrowed SNI |
| `REALITY_PRIVATE_KEY` | auto-generated | Reality x25519 private key |

## Architecture

```
┌─────────────────────────────────────┐
│         OmniSNI VPN Server          │
│  ┌───────────┐  ┌────────────────┐  │
│  │  Xray-core │  │  Management    │  │
│  │  (port 443)│  │  API (8080)    │  │
│  └─────┬─────┘  └───────┬────────┘  │
│        │                │            │
│        ▼                ▼            │
│  ┌───────────┐  ┌────────────────┐  │
│  │  VPN Tunnel│  │  Account DB    │  │
│  │  (VLESS,   │  │  (SQLite)      │  │
│  │   Trojan,  │  │  - UUIDs       │  │
│  │   SS, etc) │  │  - Expiry      │  │
│  └───────────┘  │  - Bandwidth    │  │
│                  └────────────────┘  │
└─────────────────────────────────────┘
         ↑                    ↑
    Client connects      OmniSNI platform
    with UUID            creates accounts
    from config          via API
```

## How It Works with OmniSNI Platform

1. **OmniSNI platform** calls `POST /api/accounts` on your VPN server
2. Server creates a real account in Xray's config with the UUID
3. Server returns the UUID + auto-generated client configs
4. **OmniSNI platform** gives the configs to the user
5. User imports config into V2RayNG/Clash/Shadowsocks
6. Client connects to YOUR server with the UUID
7. **Server recognizes the UUID** → VPN connection established
8. User gets internet access through the SNI tunnel

## License

MIT
