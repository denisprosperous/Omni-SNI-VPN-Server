# OmniSNI VPN Server v2.0

Self-hosted VPN server with **14 protocols** and auto-provisioning API. Deploy to any container platform.

## Supported Protocols (14!)

| # | Protocol | Engine | Port | Transport |
|---|----------|--------|------|-----------|
| 1 | VLESS + TLS | Xray | 443 | TCP |
| 2 | VLESS + Reality | Xray | 8443 | TCP |
| 3 | VLESS + WebSocket | Xray | 445 | WS+TLS |
| 4 | VLESS + gRPC | Xray | 444 | gRPC+TLS |
| 5 | VMess + TLS | Xray | 445 | TCP |
| 6 | VMess + WebSocket | Xray | 445 | WS+TLS |
| 7 | Trojan + TLS | Xray | 446 | TCP |
| 8 | Trojan + WebSocket | Xray | 447 | WS+TLS |
| 9 | Shadowsocks | Xray | 8389 | TCP+UDP |
| 10 | Shadowsocks 2022 | Xray | 8390 | TCP+UDP |
| 11 | Hysteria 2 | sing-box | 8443 | QUIC |
| 12 | TUIC v5 | sing-box | 8388 | QUIC |
| 13 | WireGuard | sing-box | 51820 | UDP |
| 14 | SSH Tunnel | system | 22 | TCP |

## Deploy to snapdeploy.dev

1. Go to https://snapdeploy.dev/containers
2. Connect GitHub → select `denisprosperous/Onmi-SNI-VPN-Server`
3. Set environment variables:
   - `ADMIN_TOKEN` = your-secret-admin-token
4. Deploy — the Dockerfile installs Xray-core + sing-box automatically

## Deploy with Docker

```bash
# Build and run
docker build -t omnisni-vpn .
docker run -d --name vpn \
  -p 443:443 -p 444:444 -p 445:445 -p 446:446 -p 447:447 \
  -p 8443:8443 -p 8388:8388 -p 8389:8390 -p 51820:51820/udp \
  -p 8080:8080 \
  -e ADMIN_TOKEN=your-secret-token \
  -v $(pwd)/data:/app/data \
  omnisni-vpn

# Or with docker-compose
ADMIN_TOKEN=your-secret-token docker-compose up -d
```

## API Usage

### Create Account (returns all client configs)
```bash
curl -X POST https://your-server:8080/api/accounts \
  -H "Authorization: Bearer your-secret-token" \
  -H "Content-Type: application/json" \
  -d '{"plan":"week","protocol":"vless","sni":"free.facebook.com"}'
```

### List Supported Protocols
```bash
curl https://your-server:8080/api/protocols
```

### Server Info
```bash
curl https://your-server:8080/api/info
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ADMIN_TOKEN` | omnisni-admin-change-me | API authentication |
| `SERVER_HOST` | auto-detected | Server public IP |
| `VPN_PORT` | 443 | Main VPN port |
| `API_PORT` | 8080 | Management API port |
| `REALITY_SNI` | www.microsoft.com | Reality borrowed hostname |
| `HY2_PORT` | 8443 | Hysteria2 port |
| `TUIC_PORT` | 8388 | TUIC port |
| `WG_PORT` | 51820 | WireGuard port |

## How It Works

```
OmniSNI Platform → POST /api/accounts → VPN Server creates UUID in Xray/sing-box
                                      → Returns client configs (VLESS, SS, Trojan, etc.)
User imports config → V2RayNG/Clash → Connects to VPN Server with UUID
                                      → Server recognizes UUID → Internet access!
```

## License

MIT
