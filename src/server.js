// server.js — OmniSNI VPN Server
// Express API + Xray-core management
//
// This server:
// 1. Generates and manages Xray-core configs (VLESS, VMess, Trojan, Shadowsocks, Reality)
// 2. Provides a REST API for account creation/listing/revocation
// 3. Auto-generates client configs with the correct UUID + SNI
// 4. Restarts Xray when accounts are added/removed

const express = require("express")
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { execSync, spawn } = require("child_process")
const { v4: uuidv4 } = require("uuid")
const Database = require("better-sqlite3")

// --- Configuration ---
const API_PORT = process.env.API_PORT || 8080
const VPN_PORT = process.env.VPN_PORT || 443
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "omnisni-admin-change-me"
const REALITY_SNI = process.env.REALITY_SNI || "www.microsoft.com"
const DATA_DIR = path.join(__dirname, "..", "data")
const CONFIG_PATH = path.join(DATA_DIR, "xray-config.json")
const DB_PATH = path.join(DATA_DIR, "accounts.db")

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

// --- Database ---
const db = new Database(DB_PATH)
db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    uuid TEXT PRIMARY KEY,
    username TEXT,
    password TEXT,
    protocol TEXT DEFAULT 'vless',
    plan TEXT DEFAULT 'week',
    expires_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    revoked INTEGER DEFAULT 0,
    bytes_in INTEGER DEFAULT 0,
    bytes_out INTEGER DEFAULT 0,
    last_used TEXT
  )
`)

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

function getServerHost() {
  if (process.env.SERVER_HOST && process.env.SERVER_HOST !== "auto") {
    return process.env.SERVER_HOST
  }
  try {
    return execSync("curl -s ifconfig.me", { timeout: 3000 }).toString().trim()
  } catch {
    return "localhost"
  }
}

function planToExpiry(plan) {
  const now = Date.now()
  switch (plan) {
    case "day": return new Date(now + 24 * 60 * 60 * 1000).toISOString()
    case "week": return new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString()
    case "twoweek": return new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString()
    case "month": return new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString()
    case "unlimited": return null
    default: return new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString()
  }
}

function generatePassword(length = 16) {
  return crypto.randomBytes(length).toString("hex").slice(0, length)
}

// --- Xray Config Generation ---

let realityKeypair = null

function getRealityKeypair() {
  if (!realityKeypair) {
    // Check if we have a saved keypair
    const keypairPath = path.join(DATA_DIR, "reality-keypair.json")
    if (fs.existsSync(keypairPath)) {
      realityKeypair = JSON.parse(fs.readFileSync(keypairPath, "utf8"))
    } else {
      realityKeypair = generateKeypair()
      fs.writeFileSync(keypairPath, JSON.stringify(realityKeypair))
    }
  }
  return realityKeypair
}

function generateXrayConfig() {
  const accounts = db.prepare("SELECT * FROM accounts WHERE revoked = 0").all()
  const keypair = getRealityKeypair()

  // Build client lists per protocol
  const vlessClients = []
  const vmessClients = []
  const trojanClients = []
  const ssPassword = generatePassword(16)

  for (const acct of accounts) {
    // Check expiry
    if (acct.expires_at && new Date(acct.expires_at) < new Date()) continue

    switch (acct.protocol) {
      case "vless":
      case "reality":
        vlessClients.push({
          id: acct.uuid,
          level: 8,
          flow: "xtls-rprx-vision",
        })
        break
      case "vmess":
        vmessClients.push({
          id: acct.uuid,
          level: 8,
          alterId: 0,
        })
        break
      case "trojan":
        trojanClients.push({
          password: acct.password,
        })
        break
    }
  }

  const inbounds = []

  // VLESS + TLS inbound (port 443)
  if (vlessClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0",
      port: parseInt(VPN_PORT),
      protocol: "vless",
      settings: {
        clients: vlessClients,
        decryption: "none",
      },
      streamSettings: {
        network: "tcp",
        security: "tls",
        tlsSettings: {
          certificates: [{
            certificateFile: path.join(DATA_DIR, "cert.pem"),
            keyFile: path.join(DATA_DIR, "key.pem"),
          }],
        },
      },
      sniffing: {
        enabled: true,
        destOverride: ["http", "tls"],
      },
    })
  }

  // VLESS + Reality inbound (port 8443, if we have reality accounts)
  const realityClients = accounts.filter(a => a.protocol === "reality" && !a.revoked)
  if (realityClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0",
      port: 8443,
      protocol: "vless",
      settings: {
        clients: realityClients.map(a => ({
          id: a.uuid,
          level: 8,
          flow: "xtls-rprx-vision",
        })),
        decryption: "none",
      },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: {
          show: false,
          dest: `${REALITY_SNI}:443`,
          serverNames: [REALITY_SNI],
          privateKey: keypair.privateKey,
          shortIds: [crypto.randomBytes(4).toString("hex")],
        },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  // Trojan inbound (port 443, shares with VLESS via fallback)
  if (trojanClients.length > 0) {
    inbounds.push({
      listen: "0.0.0.0",
      port: parseInt(VPN_PORT) + 1,
      protocol: "trojan",
      settings: {
        clients: trojanClients,
      },
      streamSettings: {
        network: "tcp",
        security: "tls",
        tlsSettings: {
          certificates: [{
            certificateFile: path.join(DATA_DIR, "cert.pem"),
            keyFile: path.join(DATA_DIR, "key.pem"),
          }],
        },
      },
    })
  }

  // Shadowsocks inbound (port 8388)
  inbounds.push({
    listen: "0.0.0.0",
    port: 8388,
    protocol: "shadowsocks",
    settings: {
      method: "chacha20-ietf-poly1305",
      password: ssPassword,
      network: "tcp,udp",
    },
  })

  const config = {
    log: { loglevel: "warning" },
    inbounds,
    outbounds: [
      { protocol: "freedom", tag: "direct" },
      { protocol: "blackhole", tag: "block" },
    ],
    routing: {
      rules: [
        { type: "field", ip: ["geoip:private"], outboundTag: "block" },
      ],
    },
  }

  return { config, ssPassword }
}

function ensureSelfSignedCert() {
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) return

  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout "${keyPath}" -out "${certPath}" -days 3650 -nodes -subj "/CN=free.facebook.com"`,
    { stdio: "pipe" }
  )
  console.log("[omnisni] Self-signed certificate generated")
}

function writeXrayConfig() {
  const { config, ssPassword } = generateXrayConfig()
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2))
  // Save SS password for client config generation
  fs.writeFileSync(path.join(DATA_DIR, "ss-password.txt"), ssPassword)
  return config
}

function restartXray() {
  // Kill existing Xray process
  try {
    execSync("pkill -f 'xray run'", { stdio: "pipe" })
  } catch { /* not running */ }

  // Start Xray in background
  const xray = spawn("/usr/local/bin/xray", ["run", "-config", CONFIG_PATH], {
    stdio: "pipe",
    detached: true,
  })
  xray.unref()
  console.log("[omnisni] Xray started (PID:", xray.pid, ")")
}

// --- Client Config Generation ---

function generateClientConfig(acct, sni, format) {
  const host = getServerHost()
  const port = VPN_PORT
  const uuid = acct.uuid

  switch (format) {
    case "v2ray": {
      return {
        content: JSON.stringify({
          log: { loglevel: "warning" },
          inbounds: [{
            port: 10808, listen: "127.0.0.1", protocol: "socks",
            settings: { auth: "noauth", udp: true },
          }],
          outbounds: [{
            protocol: "vless",
            settings: { vnext: [{ address: host, port: parseInt(port), users: [{ id: uuid, encryption: "none", level: 8, flow: "xtls-rprx-vision" }] }] },
            streamSettings: {
              network: "tcp", security: "tls",
              tlsSettings: { allowInsecure: true, serverName: sni, fingerprint: "chrome" },
            },
          }],
        }, null, 2),
        shareUrl: `vless://${uuid}@${host}:${port}?security=tls&encryption=none&headerType=&fp=chrome&type=tcp&allowInsecure=1&insecure=1&flow=xtls-rprx-vision&sni=${sni}#OmniSNI-${sni}`,
      }
    }
    case "clash": {
      return {
        content: `# clash\nmixed-port: 7890\nmode: rule\n\nproxies:\n  - name: "OmniSNI"\n    type: vless\n    server: ${host}\n    port: ${port}\n    uuid: ${uuid}\n    network: tcp\n    udp: true\n    tls: true\n    flow: xtls-rprx-vision\n    servername: ${sni}\n    client-fingerprint: chrome\n    skip-cert-verify: true\n\nproxy-groups:\n  - name: "PROXY"\n    type: select\n    proxies: ["OmniSNI", DIRECT]\n\nrules:\n  - GEOIP,private,DIRECT,no-resolve\n  - MATCH,PROXY\n`,
      }
    }
    case "shadowsocks": {
      const ssPassword = fs.existsSync(path.join(DATA_DIR, "ss-password.txt"))
        ? fs.readFileSync(path.join(DATA_DIR, "ss-password.txt"), "utf8").trim()
        : "defaultpassword"
      const ssUserInfo = Buffer.from(`chacha20-ietf-poly1305:${ssPassword}`).toString("base64")
      return {
        content: JSON.stringify({
          server: host, server_port: 8388, method: "chacha20-ietf-poly1305",
          password: ssPassword, local_address: "127.0.0.1", local_port: 1080,
        }, null, 2),
        shareUrl: `ss://${ssUserInfo}@${host}:8388#OmniSNI-${sni}`,
      }
    }
    case "trojan": {
      return {
        content: JSON.stringify({
          log: { loglevel: "warning" },
          inbounds: [{
            port: 10808, listen: "127.0.0.1", protocol: "socks",
            settings: { auth: "noauth", udp: true },
          }],
          outbounds: [{
            protocol: "trojan",
            settings: { servers: [{ address: host, port: parseInt(port) + 1, password: acct.password }] },
            streamSettings: {
              network: "tcp", security: "tls",
              tlsSettings: { allowInsecure: true, serverName: sni, fingerprint: "chrome" },
            },
          }],
        }, null, 2),
        shareUrl: `trojan://${acct.password}@${host}:${parseInt(port) + 1}?security=tls&sni=${sni}&fp=chrome&type=tcp&allowInsecure=1#OmniSNI-Trojan-${sni}`,
      }
    }
    case "sing-box": {
      return {
        content: JSON.stringify({
          log: { level: "warning" },
          inbounds: [{ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: 2080 }],
          outbounds: [{
            type: "vless", tag: "omnisni-out", server: host, server_port: parseInt(port),
            uuid, flow: "xtls-rprx-vision",
            tls: { enabled: true, server_name: sni, insecure: true, utls: { enabled: true, fingerprint: "chrome" } },
          }],
        }, null, 2),
      }
    }
    default:
      return { content: "Unknown format", shareUrl: null }
  }
}

// --- API ---

const app = express()
app.use(express.json())

// Auth middleware
function auth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "")
  if (token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" })
  }
  next()
}

// Health check (no auth)
app.get("/api/health", (req, res) => {
  const accountCount = db.prepare("SELECT COUNT(*) as c FROM accounts WHERE revoked = 0").get()
  const expiredCount = db.prepare("SELECT COUNT(*) as c FROM accounts WHERE expires_at IS NOT NULL AND expires_at < datetime('now') AND revoked = 0").get()
  res.json({
    status: "ok",
    server: getServerHost(),
    vpn_port: VPN_PORT,
    accounts: {
      total: accountCount.c,
      expired: expiredCount.c,
      active: accountCount.c - expiredCount.c,
    },
    reality_sni: REALITY_SNI,
    uptime: process.uptime(),
  })
})

// Create account
app.post("/api/accounts", auth, (req, res) => {
  const { plan = "week", protocol = "vless", sni = "free.facebook.com" } = req.body

  const uuid = uuidv4()
  const username = "omnisni-" + crypto.randomBytes(4).toString("hex")
  const password = generatePassword(16)
  const expiresAt = planToExpiry(plan)

  db.prepare(`INSERT INTO accounts (uuid, username, password, protocol, plan, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(uuid, username, password, protocol, plan, expiresAt)

  // Regenerate Xray config + restart
  writeXrayConfig()
  restartXray()

  // Generate client configs
  const acct = { uuid, username, password, protocol, plan, expires_at: expiresAt }
  const formats = ["v2ray", "clash", "shadowsocks", "trojan", "sing-box"]
  const configs = {}
  for (const fmt of formats) {
    configs[fmt] = generateClientConfig(acct, sni, fmt)
  }

  res.json({
    uuid,
    username,
    password,
    protocol,
    server: getServerHost(),
    port: VPN_PORT,
    sni,
    plan,
    expiresAt,
    configs,
  })
})

// List accounts
app.get("/api/accounts", auth, (req, res) => {
  const accounts = db.prepare("SELECT uuid, username, protocol, plan, expires_at, created_at, revoked, bytes_in, bytes_out, last_used FROM accounts ORDER BY created_at DESC").all()
  res.json({ accounts, count: accounts.length })
})

// Get specific account
app.get("/api/accounts/:uuid", auth, (req, res) => {
  const acct = db.prepare("SELECT * FROM accounts WHERE uuid = ?").get(req.params.uuid)
  if (!acct) return res.status(404).json({ error: "Not found" })
  res.json(acct)
})

// Revoke account
app.delete("/api/accounts/:uuid", auth, (req, res) => {
  const result = db.prepare("UPDATE accounts SET revoked = 1 WHERE uuid = ?").run(req.params.uuid)
  if (result.changes === 0) return res.status(404).json({ error: "Not found" })

  writeXrayConfig()
  restartXray()

  res.json({ status: "ok", message: "Account revoked" })
})

// Generate client config for an existing account
app.post("/api/config", auth, (req, res) => {
  const { uuid, format = "v2ray", sni = "free.facebook.com" } = req.body
  const acct = db.prepare("SELECT * FROM accounts WHERE uuid = ? AND revoked = 0").get(uuid)
  if (!acct) return res.status(404).json({ error: "Account not found or revoked" })

  const config = generateClientConfig(acct, sni, format)
  res.json({ uuid, format, sni, ...config })
})

// Server info
app.get("/api/info", (req, res) => {
  const keypair = getRealityKeypair()
  res.json({
    server: getServerHost(),
    vpn_port: VPN_PORT,
    api_port: API_PORT,
    reality: {
      sni: REALITY_SNI,
      publicKey: keypair.publicKey,
    },
    protocols: ["vless", "vmess", "trojan", "shadowsocks", "reality"],
    version: "1.0.0",
  })
})

// --- Initialize ---

function init() {
  console.log("[omnisni] Initializing VPN server...")

  // Generate self-signed cert
  ensureSelfSignedCert()

  // Write initial Xray config
  writeXrayConfig()

  // Start Xray
  restartXray()

  // Start API server
  app.listen(API_PORT, "0.0.0.0", () => {
    console.log(`[omnisni] Management API running on port ${API_PORT}`)
    console.log(`[omnisni] VPN server running on port ${VPN_PORT}`)
    console.log(`[omnisni] Server host: ${getServerHost()}`)
    console.log(`[omnisni] Admin token: ${ADMIN_TOKEN}`)
  })
}

init()
