// server.js — OmniSNI VPN Server (Expanded Protocol Support)
// Supports: VLESS, VMess, Trojan, Shadowsocks, VLESS+Reality,
//           Hysteria2, TUIC v5, WireGuard, VLESS+WebSocket, VLESS+gRPC,
//           VMess+WebSocket, Trojan+WebSocket, SSH tunnel
//
// Uses Xray-core for TLS-based protocols + sing-box for QUIC-based (Hysteria2, TUIC)
// Lightweight: both binaries total ~40MB

const express = require("express")
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { execSync, spawn } = require("child_process")
const { v4: uuidv4 } = require("uuid")
const Database = require("better-sqlite3")

// --- Configuration ---
// PaaS platforms (Snapdeploy, Railway, Render, Heroku) inject PORT to tell the
// container which port their edge proxy will route to. We honor it for the
// management API; VPN inbound ports are fixed because clients hard-code them.
const API_PORT = process.env.PORT || process.env.API_PORT || 8080
const VPN_PORT = process.env.VPN_PORT || 443
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "omnisni-admin-change-me"
const REALITY_SNI = process.env.REALITY_SNI || "www.microsoft.com"
const DATA_DIR = path.join(__dirname, "..", "data")
const XRAY_CONFIG_PATH = path.join(DATA_DIR, "xray-config.json")
const SINGBOX_CONFIG_PATH = path.join(DATA_DIR, "singbox-config.json")
const DB_PATH = path.join(DATA_DIR, "accounts.db")

// Ports for additional protocols
const HY2_PORT = process.env.HY2_PORT || 8443
const TUIC_PORT = process.env.TUIC_PORT || 8388
const WG_PORT = process.env.WG_PORT || 51820
const GRPC_PORT = process.env.GRPC_PORT || 444
const WS_PORT = process.env.WS_PORT || 445

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

// --- Database ---
const db = new Database(DB_PATH)
db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    uuid TEXT PRIMARY KEY,
    username TEXT,
    password TEXT,
    protocol TEXT DEFAULT 'vless',
    transport TEXT DEFAULT 'tcp',
    plan TEXT DEFAULT 'week',
    expires_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    revoked INTEGER DEFAULT 0,
    bytes_in INTEGER DEFAULT 0,
    bytes_out INTEGER DEFAULT 0,
    last_used TEXT
  )
`)

// --- Protocol definitions ---
const SUPPORTED_PROTOCOLS = [
  { id: "vless", name: "VLESS + TLS", transport: "tcp", engine: "xray", port: VPN_PORT },
  { id: "vless_ws", name: "VLESS + WebSocket + TLS", transport: "ws", engine: "xray", port: WS_PORT },
  { id: "vless_grpc", name: "VLESS + gRPC + TLS", transport: "grpc", engine: "xray", port: GRPC_PORT },
  { id: "vless_reality", name: "VLESS + Reality", transport: "reality", engine: "xray", port: VPN_PORT },
  { id: "vmess", name: "VMess + TLS", transport: "tcp", engine: "xray", port: VPN_PORT },
  { id: "vmess_ws", name: "VMess + WebSocket + TLS", transport: "ws", engine: "xray", port: WS_PORT },
  { id: "trojan", name: "Trojan + TLS", transport: "tcp", engine: "xray", port: VPN_PORT },
  { id: "trojan_ws", name: "Trojan + WebSocket + TLS", transport: "ws", engine: "xray", port: WS_PORT },
  { id: "shadowsocks", name: "Shadowsocks (chacha20-ietf-poly1305)", transport: "tcp", engine: "xray", port: 8389 },
  { id: "shadowsocks_2022", name: "Shadowsocks 2022 (blake3-aes-128-gcm)", transport: "tcp", engine: "xray", port: 8390 },
  { id: "hysteria2", name: "Hysteria 2 (QUIC)", transport: "quic", engine: "singbox", port: HY2_PORT },
  { id: "tuic", name: "TUIC v5 (QUIC)", transport: "quic", engine: "singbox", port: TUIC_PORT },
  { id: "wireguard", name: "WireGuard", transport: "udp", engine: "singbox", port: WG_PORT },
  { id: "ssh", name: "SSH Tunnel", transport: "tcp", engine: "system", port: 22 },
]

// --- Helpers ---

function generateKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519")
  const privDer = privateKey.export({ type: "pkcs8", format: "der" })
  const pubDer = publicKey.export({ type: "spki", format: "der" })
  return {
    privateKey: privDer.subarray(16).toString("base64"),
    publicKey: pubDer.subarray(12).toString("base64"),
  }
}

function generateWGKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519")
  const privDer = privateKey.export({ type: "pkcs8", format: "der" })
  const pubDer = publicKey.export({ type: "spki", format: "der" })
  return {
    privateKey: privDer.subarray(16).toString("base64"),
    publicKey: pubDer.subarray(12).toString("base64"),
  }
}

function getServerHost() {
  if (process.env.SERVER_HOST && process.env.SERVER_HOST !== "auto") return process.env.SERVER_HOST
  try { return execSync("curl -s ifconfig.me", { timeout: 3000 }).toString().trim() }
  catch { return "localhost" }
}

function planToExpiry(plan) {
  const now = Date.now()
  switch (plan) {
    case "day": return new Date(now + 86400000).toISOString()
    case "week": return new Date(now + 604800000).toISOString()
    case "twoweek": return new Date(now + 1209600000).toISOString()
    case "month": return new Date(now + 2592000000).toISOString()
    case "unlimited": return null
    default: return new Date(now + 604800000).toISOString()
  }
}

function genPassword(len = 16) { return crypto.randomBytes(len).toString("hex").slice(0, len) }
function genSS2022Key() { return crypto.randomBytes(16).toString("base64") }

// --- Cert management ---
let realityKeypair = null
let wgKeypair = null

function getRealityKeypair() {
  if (!realityKeypair) {
    const kpPath = path.join(DATA_DIR, "reality-keypair.json")
    if (fs.existsSync(kpPath)) realityKeypair = JSON.parse(fs.readFileSync(kpPath, "utf8"))
    else { realityKeypair = generateKeypair(); fs.writeFileSync(kpPath, JSON.stringify(realityKeypair)) }
  }
  return realityKeypair
}

function getWGKeypair() {
  if (!wgKeypair) {
    const kpPath = path.join(DATA_DIR, "wg-keypair.json")
    if (fs.existsSync(kpPath)) wgKeypair = JSON.parse(fs.readFileSync(kpPath, "utf8"))
    else { wgKeypair = generateWGKeypair(); fs.writeFileSync(kpPath, JSON.stringify(wgKeypair)) }
  }
  return wgKeypair
}

function ensureSelfSignedCert() {
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) return
  execSync(`openssl req -x509 -newkey rsa:2048 -keyout "${keyPath}" -out "${certPath}" -days 3650 -nodes -subj "/CN=free.facebook.com"`, { stdio: "pipe" })
  console.log("[omnisni] Self-signed certificate generated")
}

// --- Xray config (VLESS, VMess, Trojan, Shadowsocks, Reality, WS, gRPC) ---
function generateXrayConfig() {
  const accounts = db.prepare("SELECT * FROM accounts WHERE revoked = 0").all()
  const kp = getRealityKeypair()
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")

  const vlessClients = []
  const vmessClients = []
  const trojanClients = []
  const realityClients = []
  const vlessWsClients = []
  const vmessWsClients = []
  const trojanWsClients = []
  const vlessGrpcClients = []

  const ssPassword = genPassword(16)
  const ss2022Key = genSS2022Key()

  for (const acct of accounts) {
    if (acct.expires_at && new Date(acct.expires_at) < new Date()) continue
    const user = { id: acct.uuid, level: 8, flow: "xtls-rprx-vision" }

    switch (acct.protocol) {
      case "vless": vlessClients.push(user); break
      case "vless_reality": realityClients.push({ ...user, flow: "xtls-rprx-vision" }); break
      case "vless_ws": vlessWsClients.push({ id: acct.uuid, level: 8 }); break
      case "vless_grpc": vlessGrpcClients.push({ id: acct.uuid, level: 8 }); break
      case "vmess": vmessClients.push({ id: acct.uuid, level: 8, alterId: 0 }); break
      case "vmess_ws": vmessWsClients.push({ id: acct.uuid, level: 8, alterId: 0 }); break
      case "trojan": trojanClients.push({ password: acct.password }); break
      case "trojan_ws": trojanWsClients.push({ password: acct.password }); break
    }
  }

  const inbounds = []
  const tlsSettings = { certificates: [{ certificateFile: certPath, keyFile: keyPath }] }

  // VLESS + TLS (port 443)
  if (vlessClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(VPN_PORT), protocol: "vless",
      settings: { clients: vlessClients, decryption: "none" },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  // VLESS + Reality (port 443, separate inbound)
  if (realityClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: 8443, protocol: "vless",
      settings: { clients: realityClients, decryption: "none" },
      streamSettings: {
        network: "tcp", security: "reality",
        realitySettings: {
          show: false, dest: `${REALITY_SNI}:443`, serverNames: [REALITY_SNI],
          privateKey: kp.privateKey, shortIds: [crypto.randomBytes(4).toString("hex")],
        },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  // VLESS + WebSocket (port 445)
  if (vlessWsClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(WS_PORT), protocol: "vless",
      settings: { clients: vlessWsClients, decryption: "none" },
      streamSettings: {
        network: "ws", security: "tls", tlsSettings,
        wsSettings: { path: "/vless-ws" },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  // VLESS + gRPC (port 444)
  if (vlessGrpcClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(GRPC_PORT), protocol: "vless",
      settings: { clients: vlessGrpcClients, decryption: "none" },
      streamSettings: {
        network: "grpc", security: "tls", tlsSettings,
        grpcSettings: { serviceName: "omnisni" },
      },
    })
  }

  // VMess + TLS (port 443, shares with VLESS via separate inbound on alternate port)
  if (vmessClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(VPN_PORT) + 2, protocol: "vmess",
      settings: { clients: vmessClients },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
    })
  }

  // VMess + WebSocket (port 445)
  if (vmessWsClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(WS_PORT) + 1, protocol: "vmess",
      settings: { clients: vmessWsClients },
      streamSettings: {
        network: "ws", security: "tls", tlsSettings,
        wsSettings: { path: "/vmess-ws" },
      },
    })
  }

  // Trojan + TLS (port 446)
  if (trojanClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(VPN_PORT) + 3, protocol: "trojan",
      settings: { clients: trojanClients },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
    })
  }

  // Trojan + WebSocket (port 447)
  if (trojanWsClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0", port: parseInt(WS_PORT) + 2, protocol: "trojan",
      settings: { clients: trojanWsClients },
      streamSettings: {
        network: "ws", security: "tls", tlsSettings,
        wsSettings: { path: "/trojan-ws" },
      },
    })
  }

  // Shadowsocks (port 8389)
  inbounds.push({
    listen: "0.0.0.0", port: 8389, protocol: "shadowsocks",
    settings: { method: "chacha20-ietf-poly1305", password: ssPassword, network: "tcp,udp" },
  })

  // Shadowsocks 2022 (port 8390)
  inbounds.push({
    listen: "0.0.0.0", port: 8390, protocol: "shadowsocks",
    settings: { method: "2022-blake3-aes-128-gcm", password: ss2022Key, network: "tcp,udp" },
  })

  const config = {
    log: { loglevel: "warning" },
    inbounds,
    outbounds: [
      { protocol: "freedom", tag: "direct" },
      { protocol: "blackhole", tag: "block" },
    ],
    routing: { rules: [{ type: "field", ip: ["geoip:private"], outboundTag: "block" }] },
  }

  fs.writeFileSync(path.join(DATA_DIR, "ss-password.txt"), ssPassword)
  fs.writeFileSync(path.join(DATA_DIR, "ss2022-key.txt"), ss2022Key)
  return config
}

// --- sing-box config (Hysteria2, TUIC, WireGuard) ---
function generateSingBoxConfig() {
  const accounts = db.prepare("SELECT * FROM accounts WHERE revoked = 0 AND protocol IN ('hysteria2', 'tuic', 'wireguard')").all()
  const wgKp = getWGKeypair()
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")

  const hy2Users = {}
  const tuicUsers = {}
  const wgPeers = []

  for (const acct of accounts) {
    if (acct.expires_at && new Date(acct.expires_at) < new Date()) continue
    switch (acct.protocol) {
      case "hysteria2":
        hy2Users[acct.password] = acct.uuid
        break
      case "tuic":
        tuicUsers[acct.uuid] = acct.password
        break
      case "wireguard":
        wgPeers.push({
          public_key: acct.username, // We store the client's public key in username field
          allowed_ips: ["10.7.0.2/32"],
        })
        break
    }
  }

  const inbounds = []

  // Hysteria2 (port 8443, UDP/QUIC)
  if (Object.keys(hy2Users).length > 0 || true) {
    inbounds.push({
      type: "hysteria2",
      tag: "hy2-in",
      listen: "::",
      listen_port: parseInt(HY2_PORT),
      users: Object.entries(hy2Users).map(([pass, id]) => ({ name: id, password: pass })),
      tls: {
        enabled: true,
        certificate_path: certPath,
        key_path: keyPath,
      },
    })
  }

  // TUIC v5 (port 8388, UDP/QUIC)
  if (Object.keys(tuicUsers).length > 0 || true) {
    inbounds.push({
      type: "tuic",
      tag: "tuic-in",
      listen: "::",
      listen_port: parseInt(TUIC_PORT),
      users: Object.entries(tuicUsers).map(([uuid, pass]) => ({ uuid, password: pass })),
      tls: {
        enabled: true,
        certificate_path: certPath,
        key_path: keyPath,
      },
    })
  }

  // WireGuard (port 51820, UDP)
  inbounds.push({
    type: "wireguard",
    tag: "wg-in",
    listen: "::",
    listen_port: parseInt(WG_PORT),
    private_key: wgKp.privateKey,
    peers: wgPeers.length > 0 ? wgPeers : [],
  })

  return {
    log: { level: "warn" },
    inbounds,
    outbounds: [
      { type: "direct", tag: "direct" },
      { type: "block", tag: "block" },
    ],
  }
}

function writeConfigs() {
  const xrayConfig = generateXrayConfig()
  fs.writeFileSync(XRAY_CONFIG_PATH, JSON.stringify(xrayConfig, null, 2))

  const singboxConfig = generateSingBoxConfig()
  fs.writeFileSync(SINGBOX_CONFIG_PATH, JSON.stringify(singboxConfig, null, 2))
}

function restartProcesses() {
  // Kill existing
  try { execSync("pkill -f 'xray run'", { stdio: "pipe" }) } catch {}
  try { execSync("pkill -f 'sing-box run'", { stdio: "pipe" }) } catch {}

  // Start Xray
  const xray = spawn("/usr/local/bin/xray", ["run", "-config", XRAY_CONFIG_PATH], { stdio: "pipe", detached: true })
  xray.unref()
  console.log("[omnisni] Xray started (PID:", xray.pid, ")")

  // Start sing-box (if available)
  try {
    const singbox = spawn("/usr/local/bin/sing-box", ["run", "-config", SINGBOX_CONFIG_PATH], { stdio: "pipe", detached: true })
    singbox.unref()
    console.log("[omnisni] sing-box started (PID:", singbox.pid, ")")
  } catch { console.log("[omnisni] sing-box not found — Hysteria2/TUIC/WireGuard not available") }
}

// --- Client config generation ---
function generateClientConfig(acct, sni, format) {
  const host = getServerHost()
  const uuid = acct.uuid
  const kp = getRealityKeypair()

  const configs = {}

  // VLESS + TLS
  configs.v2ray = {
    content: JSON.stringify({
      log: { loglevel: "warning" },
      inbounds: [{ port: 10808, listen: "127.0.0.1", protocol: "socks", settings: { auth: "noauth", udp: true } }],
      outbounds: [{
        protocol: "vless",
        settings: { vnext: [{ address: host, port: parseInt(VPN_PORT), users: [{ id: uuid, encryption: "none", level: 8, flow: "xtls-rprx-vision" }] }] },
        streamSettings: { network: "tcp", security: "tls", tlsSettings: { allowInsecure: true, serverName: sni, fingerprint: "chrome" } },
      }],
    }, null, 2),
    shareUrl: `vless://${uuid}@${host}:${VPN_PORT}?security=tls&encryption=none&headerType=&fp=chrome&type=tcp&allowInsecure=1&insecure=1&flow=xtls-rprx-vision&sni=${sni}#OmniSNI-${sni}`,
  }

  // VLESS + Reality
  configs.reality = {
    content: JSON.stringify({
      log: { loglevel: "warning" },
      inbounds: [{ port: 10808, listen: "127.0.0.1", protocol: "socks", settings: { auth: "noauth", udp: true } }],
      outbounds: [{
        protocol: "vless",
        settings: { vnext: [{ address: host, port: 8443, users: [{ id: uuid, encryption: "none", level: 8, flow: "xtls-rprx-vision" }] }] },
        streamSettings: {
          network: "tcp", security: "reality",
          realitySettings: { serverName: REALITY_SNI, fingerprint: "chrome", publicKey: kp.publicKey, shortId: crypto.randomBytes(4).toString("hex"), spiderX: "/", show: false },
        },
      }],
    }, null, 2),
    shareUrl: `vless://${uuid}@${host}:8443?security=reality&sni=${REALITY_SNI}&fp=chrome&type=tcp&flow=xtls-rprx-vision&pbk=${kp.publicKey}&sid=${crypto.randomBytes(4).toString("hex")}&encryption=none#OmniSNI-Reality-${sni}`,
  }

  // VLESS + WebSocket
  configs.vless_ws = {
    shareUrl: `vless://${uuid}@${host}:${WS_PORT}?security=tls&encryption=none&type=ws&host=${sni}&path=%2Fvless-ws&sni=${sni}&fp=chrome&allowInsecure=1#OmniSNI-WS-${sni}`,
  }

  // VLESS + gRPC
  configs.vless_grpc = {
    shareUrl: `vless://${uuid}@${host}:${GRPC_PORT}?security=tls&encryption=none&type=grpc&serviceName=omnisni&sni=${sni}&fp=chrome&allowInsecure=1#OmniSNI-gRPC-${sni}`,
  }

  // Clash Meta
  configs.clash = {
    content: `# clash\nmixed-port: 7890\nmode: rule\n\nproxies:\n  - name: "OmniSNI-VLESS"\n    type: vless\n    server: ${host}\n    port: ${VPN_PORT}\n    uuid: ${uuid}\n    network: tcp\n    udp: true\n    tls: true\n    flow: xtls-rprx-vision\n    servername: ${sni}\n    client-fingerprint: chrome\n    skip-cert-verify: true\n  - name: "OmniSNI-Reality"\n    type: vless\n    server: ${host}\n    port: 8443\n    uuid: ${uuid}\n    network: tcp\n    tls: true\n    flow: xtls-rprx-vision\n    servername: ${REALITY_SNI}\n    reality-opts:\n      public-key: ${kp.publicKey}\n      short-id: ${crypto.randomBytes(4).toString("hex")}\n    client-fingerprint: chrome\n  - name: "OmniSNI-WS"\n    type: vless\n    server: ${host}\n    port: ${WS_PORT}\n    uuid: ${uuid}\n    network: ws\n    tls: true\n    servername: ${sni}\n    ws-opts:\n      path: /vless-ws\n      headers:\n        Host: ${sni}\n    skip-cert-verify: true\n\nproxy-groups:\n  - name: "PROXY"\n    type: select\n    proxies: ["OmniSNI-VLESS", "OmniSNI-Reality", "OmniSNI-WS", DIRECT]\n\nrules:\n  - GEOIP,private,DIRECT,no-resolve\n  - MATCH,PROXY\n`,
  }

  // Shadowsocks
  const ssPassword = fs.existsSync(path.join(DATA_DIR, "ss-password.txt")) ? fs.readFileSync(path.join(DATA_DIR, "ss-password.txt"), "utf8").trim() : genPassword(16)
  configs.shadowsocks = {
    content: JSON.stringify({ server: host, server_port: 8389, method: "chacha20-ietf-poly1305", password: ssPassword, local_address: "127.0.0.1", local_port: 1080 }, null, 2),
    shareUrl: `ss://${Buffer.from(`chacha20-ietf-poly1305:${ssPassword}`).toString("base64")}@${host}:8389#OmniSNI-${sni}`,
  }

  // Shadowsocks 2022
  const ss2022Key = fs.existsSync(path.join(DATA_DIR, "ss2022-key.txt")) ? fs.readFileSync(path.join(DATA_DIR, "ss2022-key.txt"), "utf8").trim() : genSS2022Key()
  configs.shadowsocks_2022 = {
    shareUrl: `ss://2022-blake3-aes-128-gcm:${ss2022Key}@${host}:8390#OmniSNI-SS2022-${sni}`,
  }

  // Trojan
  configs.trojan = {
    shareUrl: `trojan://${acct.password}@${host}:${parseInt(VPN_PORT) + 3}?security=tls&sni=${sni}&fp=chrome&type=tcp&allowInsecure=1#OmniSNI-Trojan-${sni}`,
  }

  // Hysteria2
  configs.hysteria2 = {
    shareUrl: `hysteria2://${acct.password}@${host}:${HY2_PORT}?insecure=1&sni=${sni}#OmniSNI-Hy2-${sni}`,
  }

  // TUIC v5
  configs.tuic = {
    shareUrl: `tuic://${uuid}:${acct.password}@${host}:${TUIC_PORT}?sni=${sni}&congestion_control=bbr&alpn=h3#OmniSNI-TUIC-${sni}`,
  }

  // WireGuard
  const wgKp = getWGKeypair()
  const wgClientKp = generateWGKeypair()
  configs.wireguard = {
    content: `[Interface]\nPrivateKey = ${wgClientKp.privateKey}\nAddress = 10.7.0.2/32\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = ${wgKp.publicKey}\nEndpoint = ${host}:${WG_PORT}\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 25\n`,
  }

  // sing-box (NekoBox)
  configs.sing_box = {
    content: JSON.stringify({
      log: { level: "warning" },
      inbounds: [{ type: "mixed", tag: "in", listen: "127.0.0.1", listen_port: 2080 }],
      outbounds: [{
        type: "vless", tag: "out", server: host, server_port: parseInt(VPN_PORT),
        uuid, flow: "xtls-rprx-vision",
        tls: { enabled: true, server_name: sni, insecure: true, utls: { enabled: true, fingerprint: "chrome" } },
      }],
    }, null, 2),
  }

  // Return the requested format or all
  if (format && format !== "all") return configs[format] || configs.v2ray
  return configs
}

// --- API ---
const app = express()
app.use(express.json())

function auth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "")
  if (token !== ADMIN_TOKEN) return res.status(401).json({ error: "Unauthorized" })
  next()
}

// Health (no auth)
app.get("/api/health", (req, res) => {
  const total = db.prepare("SELECT COUNT(*) as c FROM accounts WHERE revoked = 0").get()
  const expired = db.prepare("SELECT COUNT(*) as c FROM accounts WHERE expires_at IS NOT NULL AND expires_at < datetime('now') AND revoked = 0").get()
  res.json({
    status: "ok", server: getServerHost(), vpn_port: VPN_PORT,
    protocols: SUPPORTED_PROTOCOLS.map(p => p.id),
    accounts: { total: total.c, expired: expired.c, active: total.c - expired.c },
    reality_sni: REALITY_SNI, uptime: process.uptime(),
  })
})

// Server info (no auth — needed by OmniSNI platform to discover capabilities)
app.get("/api/info", (req, res) => {
  const kp = getRealityKeypair()
  const wgKp = getWGKeypair()
  res.json({
    server: getServerHost(), vpn_port: VPN_PORT,
    protocols: SUPPORTED_PROTOCOLS,
    reality: { sni: REALITY_SNI, publicKey: kp.publicKey },
    wireguard: { publicKey: wgKp.publicKey, port: WG_PORT },
    version: "2.0.0",
  })
})

// Create account
app.post("/api/accounts", auth, (req, res) => {
  const { plan = "week", protocol = "vless", sni = "free.facebook.com" } = req.body

  // Validate protocol
  const validProtocol = SUPPORTED_PROTOCOLS.find(p => p.id === protocol || p.id === protocol.replace("_ws", "").replace("_grpc", "").replace("_reality", ""))
  if (!validProtocol && !SUPPORTED_PROTOCOLS.find(p => p.id === protocol)) {
    return res.status(400).json({ error: `Invalid protocol. Supported: ${SUPPORTED_PROTOCOLS.map(p => p.id).join(", ")}` })
  }

  const uuid = uuidv4()
  const username = "omnisni-" + crypto.randomBytes(4).toString("hex")
  const password = genPassword(16)
  const expiresAt = planToExpiry(plan)

  db.prepare("INSERT INTO accounts (uuid, username, password, protocol, plan, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(uuid, username, password, protocol, plan, expiresAt)

  writeConfigs()
  restartProcesses()

  const acct = { uuid, username, password, protocol, plan, expires_at: expiresAt }
  const configs = generateClientConfig(acct, sni, "all")

  res.json({ uuid, username, password, protocol, server: getServerHost(), port: VPN_PORT, sni, plan, expiresAt, configs })
})

// List accounts
app.get("/api/accounts", auth, (req, res) => {
  const accounts = db.prepare("SELECT uuid, username, protocol, plan, expires_at, created_at, revoked, bytes_in, bytes_out, last_used FROM accounts ORDER BY created_at DESC").all()
  res.json({ accounts, count: accounts.length, protocols: SUPPORTED_PROTOCOLS.map(p => p.id) })
})

// Get account
app.get("/api/accounts/:uuid", auth, (req, res) => {
  const acct = db.prepare("SELECT * FROM accounts WHERE uuid = ?").get(req.params.uuid)
  if (!acct) return res.status(404).json({ error: "Not found" })
  res.json(acct)
})

// Revoke
app.delete("/api/accounts/:uuid", auth, (req, res) => {
  const result = db.prepare("UPDATE accounts SET revoked = 1 WHERE uuid = ?").run(req.params.uuid)
  if (result.changes === 0) return res.status(404).json({ error: "Not found" })
  writeConfigs()
  restartProcesses()
  res.json({ status: "ok", message: "Account revoked" })
})

// Generate config for existing account
app.post("/api/config", auth, (req, res) => {
  const { uuid, format = "all", sni = "free.facebook.com" } = req.body
  const acct = db.prepare("SELECT * FROM accounts WHERE uuid = ? AND revoked = 0").get(uuid)
  if (!acct) return res.status(404).json({ error: "Account not found or revoked" })
  const config = generateClientConfig(acct, sni, format)
  res.json({ uuid, format, sni, ...config })
})

// List supported protocols
app.get("/api/protocols", (req, res) => {
  res.json({ protocols: SUPPORTED_PROTOCOLS })
})

// --- Init ---
function init() {
  console.log("[omnisni] Initializing VPN Server v2.0.0...")
  console.log("[omnisni] Supported protocols:", SUPPORTED_PROTOCOLS.map(p => p.id).join(", "))
  ensureSelfSignedCert()
  writeConfigs()
  restartProcesses()

  app.listen(API_PORT, "0.0.0.0", () => {
    console.log(`[omnisni] Management API on port ${API_PORT}`)
    console.log(`[omnisni] VPN server on port ${VPN_PORT}`)
    console.log(`[omnisni] Server host: ${getServerHost()}`)
    console.log(`[omnisni] Admin token: ${ADMIN_TOKEN}`)
  })
}

init()
