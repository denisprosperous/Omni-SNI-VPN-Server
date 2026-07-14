# OmniSNI VPN Server v2.0

Self-hosted VPN server with **14 protocols** and an auto-provisioning API.
Powered by [Xray-core](https://github.com/XTLS/Xray-core) (TLS-based protocols)
+ [sing-box](https://github.com/SagerNet/sing-box) (QUIC-based protocols).

---

## Why deployments were failing on Snapdeploy

Three root causes — all fixed in this commit:

1. **`.gitignore` had `*.json`** which silently excluded `package.json` and
   `snapdeploy.json` from the repo. The Dockerfile's `COPY package.json ./`
   step failed because the file was never pushed to GitHub.
2. **Dockerfile exposed 11 ports + UDP** which most PaaS validation layers
   reject (they only route one HTTP port per container).
3. **Git remote URL had a typo** (`Onmi` → should be `Omni`), so pushes were
   landing on the wrong repo.

### Fixes applied

- `.gitignore` now only ignores `node_modules/`, `data/`, `*.db`, `*.pem`,
  `*.key`, `.env*`. `package.json` and `snapdeploy.json` are committed.
- Dockerfile exposes **only port 8080** (HTTP API). VPN ports are opened
  inside the container and documented for self-host / fly.io / raw VPS where
  TCP+UDP routing is available.
- All environment variables have safe defaults baked into the Dockerfile
  via `ENV` directives, so the only variable you MUST set is `ADMIN_TOKEN`.
- Git remote URL corrected to
  `https://github.com/denisprosperous/Omni-SNI-VPN-Server.git`.

---

## Supported protocols (14)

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

---

## Deploy to Snapdeploy

1. Go to **https://snapdeploy.dev/containers**
2. Click **New Container → Deploy from GitHub**
3. Select repo: **`denisprosperous/Omni-SNI-VPN-Server`** (note: `Omni`, not `Onmi`)
   and branch **`main`**
4. Set the **container name** to a lowercase string matching
   `^[a-z0-9][a-z0-9-]*[a-z0-9]$` — e.g. `omnisni-vpn-server`
5. Under **Environment Variables**, set at minimum:
   - `ADMIN_TOKEN` = `<long random string>` (generate with `openssl rand -hex 32`)
6. Click **Deploy**. The Dockerfile will:
   - Pull `node:20-slim`
   - Install `curl`, `wget`, `unzip`, `openssl`, `sqlite3`
   - Download Xray-core v25.1.30 (~25 MB)
   - Download sing-box v1.11.3 (~15 MB)
   - `npm install` Express + better-sqlite3 + uuid
   - Generate a self-signed TLS certificate on first boot
   - Start Xray + sing-box + the management API on port 8080

### All environment variables (copy-paste into Snapdeploy)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ADMIN_TOKEN` | **YES** | — | Secret token for management API auth. Generate with `openssl rand -hex 32`. |
| `SERVER_HOST` | no | `auto` | Public hostname or IP returned in client configs. `auto` calls ifconfig.me at startup. |
| `API_PORT` | no | `8080` | Management API port. Snapdeploy injects `PORT` automatically — usually leave default. |
| `VPN_PORT` | no | `443` | Public port for VLESS+TLS / VMess+TLS inbounds. |
| `REALITY_SNI` | no | `www.microsoft.com` | SNI used by VLESS+Reality for camouflage. |
| `WS_PORT` | no | `445` | VLESS / VMess / Trojan over WebSocket port. |
| `GRPC_PORT` | no | `444` | VLESS+gRPC port. |
| `HY2_PORT` | no | `8443` | Hysteria2 (QUIC) port. Needs UDP routing. |
| `TUIC_PORT` | no | `8388` | TUIC v5 (QUIC) port. Needs UDP routing. |
| `WG_PORT` | no | `51820` | WireGuard (UDP) port. |

> **Note on VPN ports**: Snapdeploy (like Railway, Render, Heroku) only routes
> one HTTP port per container to a public URL. The management API will be
> reachable at `https://<your-container>.snapdeploy.dev`. VPN protocols that
> need raw TCP/UDP (VLESS, Trojan, Hysteria2, etc.) require a host with full
> TCP+UDP routing — **fly.io**, **Hetzner Cloud**, **DigitalOcean Droplet**,
> or any raw VPS. The Dockerfile + `docker-compose.yml` work unchanged on
> those platforms; just uncomment the VPN port mappings in `docker-compose.yml`.

---

## Deploy with Docker (raw VPS — full VPN support)

```bash
# 1. Clone
git clone https://github.com/denisprosperous/Omni-SNI-VPN-Server.git
cd Omni-SNI-VPN-Server

# 2. Set your admin token
export ADMIN_TOKEN=$(openssl rand -hex 32)
echo "Your ADMIN_TOKEN is: $ADMIN_TOKEN"

# 3. Build + run with all VPN ports
docker build -t omnisni-vpn .
docker run -d --name vpn \
  -p 443:443 -p 444:444 -p 445:445 -p 446:446 -p 447:447 \
  -p 8443:8443 -p 8388:8388 -p 8389:8389 -p 8390:8390 \
  -p 51820:51820/udp \
  -p 8080:8080 \
  -e ADMIN_TOKEN=$ADMIN_TOKEN \
  -v $(pwd)/data:/app/data \
  --restart unless-stopped \
  omnisni-vpn

# Or with docker-compose (uncomment VPN ports first)
ADMIN_TOKEN=$ADMIN_TOKEN docker-compose up -d
```

---

## API usage

### Create account (returns all client configs)
```bash
curl -X POST https://your-server:8080/api/accounts \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"plan":"week","protocol":"vless","sni":"free.facebook.com"}'
```

### List supported protocols
```bash
curl https://your-server:8080/api/protocols
```

### Server info (no auth — used by OmniSNI to discover capabilities)
```bash
curl https://your-server:8080/api/info
```

### Health check
```bash
curl https://your-server:8080/api/health
```

---

## How it works

```
OmniSNI Platform → POST /api/accounts  → VPN Server creates UUID in Xray/sing-box
                                        → Returns client configs (VLESS, SS, Trojan, …)
User imports config → V2RayNG/Clash    → Connects to VPN Server with UUID
                                        → Server recognizes UUID → Internet access
```

---

## License

MIT
