# OmniSNI VPN Server — VirtualBox Setup Guide

This guide walks you through setting up the OmniSNI VPN Server on a VirtualBox VM
using Ubuntu Server. After setup, the VM will serve all 25 config flavors from the
OmniSNI platform.

---

## Prerequisites

- **VirtualBox 7.0+** (download from https://www.virtualbox.org/)
- **Ubuntu Server ISO** (24.04 LTS recommended, 26.04 also works)
  - Download from https://ubuntu.com/download/server
- **8 GB free RAM** (4 GB for the VM, 4 GB for your host)
- **20 GB free disk space**
- **A network connection** (the VM needs internet to download Xray/sing-box)

---

## Step 1: Create the VirtualBox VM

1. **Open VirtualBox** → Click **New**

2. **VM Settings:**

| Setting | Value |
|---------|-------|
| Name | `OmniSNI-VPN-Server` |
| Type | Linux |
| Version | Ubuntu (64-bit) |
| Memory | **4096 MB** (4 GB) |
| Processors | **2 CPU** (or more if available) |
| Disk size | **20 GB** |
| Disk type | Dynamically allocated (VDI) |

3. **Click "Create"**

---

## Step 2: Configure VM Network (CRITICAL)

The VM must use a **Bridged Adapter** so it gets its own IP address on your LAN.
Without this, VPN configs won't be reachable from other devices.

1. Select the VM → Click **Settings** → **Network**

2. **Adapter 1:**
   - Attached to: **Bridged Adapter**
   - Name: (select your host's network interface — e.g., `wlan0`, `eth0`, `en0`)
   - Advanced:
     - Promiscuous Mode: **Allow All**
     - MAC Address: (leave default)

3. Click **OK**

> **Why Bridged?** With "NAT" (the default), the VM gets a private IP that only
> the host can reach. With "Bridged", the VM gets an IP on your router's network
> (e.g., `192.168.1.50`) that any device on your WiFi can connect to.

---

## Step 3: Mount the Ubuntu ISO and Install

1. Select the VM → Click **Settings** → **Storage**
2. Under "Controller: IDE", click the empty CD icon
3. Click "Choose a disk file" → select your Ubuntu Server ISO
4. Check "Live CD/DVD" → Click **OK**
5. Click **Start** to boot the VM

### During Ubuntu Installation:

| Prompt | Selection |
|--------|-----------|
| Language | English |
| Installer update | Continue without updating |
| Keyboard | English (US) |
| Installation type | Ubuntu Server (minimal) |
| Network | Auto-configure (DHCP) — **note the IP address shown!** |
| Proxy | (leave blank) |
| Mirror | Default |
| Storage | Use entire disk + Set up as LVM |
| Storage encryption | No |
| Profile setup | |
| - Name | `omnisni` |
| - Server name | `vpn-server` |
| - Username | `omnisni` |
| - Password | (choose a strong password) |
| SSH Setup | ✅ **Check "Install OpenSSH server"** |
| Snaps | Skip (uncheck all) |

6. Wait for installation to complete (~10-15 minutes)
7. Remove the ISO when prompted → Reboot

---

## Step 4: SSH into the VM (from your host machine)

After reboot, the VM will show its IP address on the login screen (e.g., `192.168.1.50`).

From your host machine's terminal:

```bash
ssh omnisni@192.168.1.50
```

Enter the password you set during installation.

---

## Step 5: Run the OmniSNI Installer

Once logged in via SSH:

```bash
# Download the installer
wget https://raw.githubusercontent.com/denisprosperous/Omni-SNI-VPN-Server/main/setup/install.sh

# Make it executable
chmod +x install.sh

# Run it (needs root)
sudo ./install.sh
```

The installer will:
1. Install system dependencies (curl, wget, openssl, ufw)
2. Download Xray-core v25.1.30
3. Download sing-box v1.11.3
4. Install Node.js 20 LTS
5. Clone the OmniSNI VPN Server from GitHub
6. Generate a self-signed TLS certificate
7. Configure the UFW firewall (open all VPN ports)
8. Create a systemd service (auto-starts on boot)

**The installer prints:**
- The VM's IP address
- The management API URL
- **The ADMIN_TOKEN** (save this — you need it for the OmniSNI platform)

---

## Step 6: Verify the Server is Running

From your host machine:

```bash
# Test the health endpoint
curl http://192.168.1.50:3000/api/health
```

You should see:
```json
{
  "status": "ok",
  "server": "192.168.1.50",
  "api_port": 3000,
  "protocols": ["vless", "vless_reality", "vless_ws", ...],
  "accounts": { "active": 0 },
  "version": "2.1.0"
}
```

---

## Step 7: Connect to the OmniSNI Platform

1. Go to https://omni-sni.vercel.app
2. Navigate to **Settings** → scroll to **Tunnel Servers**
3. Add a new server:

| Field | Value |
|-------|-------|
| Label | `Local VPS (VirtualBox)` |
| Host | `192.168.1.50` (your VM's IP) |
| Port | `3000` |
| Admin Token | (paste the token from the installer output) |
| Protocols | All (auto-detected) |

4. Click **Save** → the platform will verify the connection
5. When generating configs, select this server — configs will use your local VPN server

---

## Step 8: (Optional) Port Forwarding for External Access

If you want devices OUTSIDE your home network (e.g., your phone on mobile data)
to connect to the VPN server:

1. Log into your router's admin panel (usually `http://192.168.1.1`)
2. Find **Port Forwarding** (sometimes under "NAT" or "Advanced")
3. Forward these ports to the VM's IP (`192.168.1.50`):

| External Port | Internal Port | Protocol | Purpose |
|---------------|---------------|----------|---------|
| 443 | 443 | TCP | VLESS+TLS |
| 8443 | 8443 | TCP | VLESS+Reality |
| 8388 | 8388 | UDP | TUIC |
| 8444 | 8444 | UDP | Hysteria2 |
| 51820 | 51820 | UDP | WireGuard |

4. Your **public IP** (find it at https://whatismyip.com) is what goes in the
   OmniSNI platform's server settings instead of the local IP.

> **Note:** If your ISP gives you a dynamic IP (changes periodically), use a
> free Dynamic DNS service like DuckDNS (https://www.duckdns.org/) to get a
> hostname that always points to your home network.

---

## Management Commands

```bash
# Check if the service is running
sudo systemctl status omnisni-vpn

# View live logs
sudo journalctl -u omnisni-vpn -f

# Restart the service
sudo systemctl restart omnisni-vpn

# Stop the service
sudo systemctl stop omnisni-vpn

# Check which ports are open
sudo ufw status

# Check Xray is running
pgrep -a xray

# Check sing-box is running
pgrep -a sing-box

# View the generated Xray config
cat /opt/omnisni-vpn/data/xray-config.json

# View the generated sing-box config
cat /opt/omnisni-vpn/data/singbox-config.json

# List all VPN accounts
curl http://localhost:3000/api/accounts -H "Authorization: Bearer YOUR_ADMIN_TOKEN"
```

---

## Troubleshooting

### VM has no internet
- Check Network settings → Adapter 1 → should be "Bridged Adapter"
- Check the VM got a DHCP lease: `ip addr` (should show an IP like 192.168.x.x)
- Try: `sudo dhclient eth0`

### Health endpoint not reachable
- Check the service is running: `sudo systemctl status omnisni-vpn`
- Check the port is open: `sudo ufw status` (should list 3000)
- Check it's listening: `ss -tlnp | grep 3000`
- Check logs: `sudo journalctl -u omnisni-vpn -n 50`

### VPN configs don't connect
- Ensure the VM's firewall allows the VPN port: `sudo ufw status`
- Ensure port forwarding is set up on your router (for external access)
- Check Xray logs: `sudo journalctl -u omnisni-vpn -f | grep xray`
- Test TLS from another machine: `openssl s_client -connect VM_IP:443 -servername free.facebook.com`

### Xray crashes on startup
- Check the config is valid: `/usr/local/bin/xray run -test -config /opt/omnisni-vpn/data/xray-config.json`
- Check the TLS cert exists: `ls -la /opt/omnisni-vpn/data/cert.pem /opt/omnisni-vpn/data/key.pem`
- Regenerate cert: `cd /opt/omnisni-vpn/data && sudo openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 3650 -nodes -subj "/CN=free.facebook.com"`

### VM IP changes on reboot
- Set a static IP in Ubuntu: `sudo nano /etc/netplan/01-netcfg.yaml`
- Or set a DHCP reservation in your router (easier — recommended)
