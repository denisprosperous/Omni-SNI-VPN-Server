// server.js — OmniSNI VPN Server v2.1
// Pure-JS implementation: no native dependencies (no better-sqlite3).
// Storage: JSON file. VPN engines: Xray-core + sing-box.
//
// Supported protocols (14):
//   VLESS+TLS, VLESS+Reality, VLESS+WS, VLESS+gRPC,
//   VMess+TLS, VMess+WS, Trojan+TLS, Trojan+WS,
//   Shadowsocks, Shadowsocks-2022,
//   Hysteria2, TUIC v5, WireGuard, SSH

const express = require("express")
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { execSync, spawn } = require("child_process")
const { v4: uuidv4 } = require("uuid")

// ─── Configuration ───────────────────────────────────────────────
// PaaS convention: the platform injects PORT (e.g. Snapdeploy uses 3000).
// We honor PORT first, then API_PORT, then default to 3000.
const API_PORT = parseInt(process.env.PORT || process.env.API_PORT || "3000", 10)
const VPN_PORT = parseInt(process.env.VPN_PORT || "443", 10)
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "omnisni-admin-change-me"
const REALITY_SNI = process.env.REALITY_SNI || "www.microsoft.com"
const DATA_DIR = path.join(__dirname, "..", "data")
const XRAY_CONFIG_PATH = path.join(DATA_DIR, "xray-config.json")
const SINGBOX_CONFIG_PATH = path.join(DATA_DIR, "singbox-config.json")
const DB_PATH = path.join(DATA_DIR, "accounts.json")

// VPN inbound ports — each protocol gets a UNIQUE port (no collisions).
// Previous version used VPN_PORT+N arithmetic which caused conflicts:
//   VMess+TLS was VPN_PORT+2=445 (clashed with VLESS+WS=445)
//   VMess+WS  was WS_PORT+1=446  (clashed with Trojan+TLS=446)
//   Hysteria2 was 8443            (clashed with VLESS+Reality=8443)
// Now every protocol has its own explicit port.
const VLESS_PORT      = VPN_PORT                          // 443  TCP
const REALITY_PORT    = parseInt(process.env.REALITY_PORT    || "8443", 10)  // TCP
const VLESS_WS_PORT   = parseInt(process.env.WS_PORT         || "445",  10)  // TCP
const VLESS_GRPC_PORT = parseInt(process.env.GRPC_PORT       || "444",  10)  // TCP
const VMESS_PORT      = parseInt(process.env.VMESS_PORT      || "2053", 10)  // TCP (Cloudflare HTTPS alt)
const VMESS_WS_PORT   = parseInt(process.env.VMESS_WS_PORT   || "2096", 10)  // TCP (Cloudflare HTTPS alt)
const TROJAN_PORT     = parseInt(process.env.TROJAN_PORT     || "446",  10)  // TCP
const TROJAN_WS_PORT  = parseInt(process.env.TROJAN_WS_PORT  || "447",  10)  // TCP
const SS_PORT         = parseInt(process.env.SS_PORT         || "8389", 10)  // TCP+UDP
const SS2022_PORT     = parseInt(process.env.SS2022_PORT     || "8390", 10)  // TCP+UDP
const HY2_PORT        = parseInt(process.env.HY2_PORT        || "8444", 10)  // UDP (was 8443, clashed with Reality)
const TUIC_PORT       = parseInt(process.env.TUIC_PORT       || "8388", 10)  // UDP
const WG_PORT         = parseInt(process.env.WG_PORT         || "51820", 10)  // UDP

// Sanity check: ensure no two protocols share a port.
// (TCP and UDP can share a port number, so we only flag same-protocol-type clashes.)
; (function verifyNoPortConflicts() {
  const tcpPorts = {
    "VLESS+TLS": VLESS_PORT, "VLESS+Reality": REALITY_PORT,
    "VLESS+WS": VLESS_WS_PORT, "VLESS+gRPC": VLESS_GRPC_PORT,
    "VMess+TLS": VMESS_PORT, "VMess+WS": VMESS_WS_PORT,
    "Trojan+TLS": TROJAN_PORT, "Trojan+WS": TROJAN_WS_PORT,
    "Shadowsocks": SS_PORT, "Shadowsocks-2022": SS2022_PORT,
  }
  const udpPorts = {
    "Hysteria2": HY2_PORT, "TUIC": TUIC_PORT, "WireGuard": WG_PORT,
  }
  const seen = {}
  for (const [name, port] of Object.entries({ ...tcpPorts, ...udpPorts })) {
    if (seen[port]) {
      console.error(`[omnisni] FATAL: port conflict — ${name} and ${seen[port]} both use ${port}`)
      process.exit(1)
    }
    seen[port] = name
  }
})()

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

// ─── JSON file storage (replaces better-sqlite3) ─────────────────
const store = {
  _data: null,
  load() {
    if (this._data) return this._data
    try {
      this._data = JSON.parse(fs.readFileSync(DB_PATH, "utf8"))
    } catch {
      this._data = { accounts: [] }
      this.save()
    }
    return this._data
  },
  save() {
    fs.writeFileSync(DB_PATH, JSON.stringify(this._data, null, 2))
  },
  // account operations
  insert(acct) {
    const d = this.load()
    d.accounts.push(acct)
    this.save()
  },
  get(uuid) {
    return this.load().accounts.find(a => a.uuid === uuid) || null
  },
  all() {
    return this.load().accounts
  },
  active() {
    const now = new Date().toISOString()
    return this.load().accounts.filter(a =>
      !a.revoked && (!a.expires_at || a.expires_at > now)
    )
  },
  update(uuid, fields) {
    const d = this.load()
    const i = d.accounts.findIndex(a => a.uuid === uuid)
    if (i === -1) return false
    d.accounts[i] = { ...d.accounts[i], ...fields }
    this.save()
    return true
  },
  countActive() {
    return this.active().length
  },
}

// ─── Protocol definitions ────────────────────────────────────────
const SUPPORTED_PROTOCOLS = [
  { id: "vless",            name: "VLESS + TLS",                    engine: "xray",    port: VLESS_PORT },
  { id: "vless_reality",    name: "VLESS + Reality",                engine: "xray",    port: REALITY_PORT },
  { id: "vless_ws",         name: "VLESS + WebSocket + TLS",        engine: "xray",    port: VLESS_WS_PORT },
  { id: "vless_grpc",       name: "VLESS + gRPC + TLS",             engine: "xray",    port: VLESS_GRPC_PORT },
  { id: "vmess",            name: "VMess + TLS",                    engine: "xray",    port: VMESS_PORT },
  { id: "vmess_ws",         name: "VMess + WebSocket + TLS",        engine: "xray",    port: VMESS_WS_PORT },
  { id: "trojan",           name: "Trojan + TLS",                   engine: "xray",    port: TROJAN_PORT },
  { id: "trojan_ws",        name: "Trojan + WebSocket + TLS",       engine: "xray",    port: TROJAN_WS_PORT },
  { id: "shadowsocks",      name: "Shadowsocks (chacha20)",         engine: "xray",    port: SS_PORT },
  { id: "shadowsocks_2022", name: "Shadowsocks 2022 (blake3)",      engine: "xray",    port: SS2022_PORT },
  { id: "hysteria2",        name: "Hysteria 2 (QUIC)",              engine: "singbox", port: HY2_PORT },
  { id: "tuic",             name: "TUIC v5 (QUIC)",                 engine: "singbox", port: TUIC_PORT },
  { id: "wireguard",        name: "WireGuard",                      engine: "singbox", port: WG_PORT },
  { id: "ssh",              name: "SSH Tunnel",                     engine: "system",  port: 22 },
]

// ─── Helpers ─────────────────────────────────────────────────────
function generateKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519")
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).subarray(16).toString("base64"),
    publicKey:  publicKey.export({ type: "spki",  format: "der" }).subarray(12).toString("base64"),
  }
}

function getServerHost() {
  if (process.env.SERVER_HOST && process.env.SERVER_HOST !== "auto") return process.env.SERVER_HOST
  try { return execSync("curl -s --max-time 3 ifconfig.me", { timeout: 4000 }).toString().trim() }
  catch { return "localhost" }
}

function planToExpiry(plan) {
  const now = Date.now()
  const map = { day: 86400000, week: 604800000, twoweek: 1209600000, month: 2592000000 }
  return map[plan] ? new Date(now + map[plan]).toISOString() : null
}

function genPassword(len = 16) { return crypto.randomBytes(len).toString("hex").slice(0, len) }
function genSS2022Key() { return crypto.randomBytes(16).toString("base64") }

// ─── Persistent keypairs & cert ──────────────────────────────────
function loadOrGenerateKeypair(filename) {
  const p = path.join(DATA_DIR, filename)
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"))
  const kp = generateKeypair()
  fs.writeFileSync(p, JSON.stringify(kp))
  return kp
}

function ensureSelfSignedCert() {
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) return
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout "${keyPath}" -out "${certPath}" -days 3650 -nodes -subj "/CN=free.facebook.com"`,
    { stdio: "pipe" }
  )
  console.log("[omnisni] Self-signed TLS certificate generated")
}

// ─── Xray config generation ──────────────────────────────────────
function generateXrayConfig() {
  const accounts = store.active()
  const kp = loadOrGenerateKeypair("reality-keypair.json")
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")
  const tlsSettings = { certificates: [{ certificateFile: certPath, keyFile: keyPath }] }

  const buckets = {
    vless: [], vless_reality: [], vless_ws: [], vless_grpc: [],
    vmess: [], vmess_ws: [],
    trojan: [], trojan_ws: [],
  }

  for (const a of accounts) {
    switch (a.protocol) {
      case "vless":         buckets.vless.push({ id: a.uuid, level: 8, flow: "xtls-rprx-vision" }); break
      case "vless_reality": buckets.vless_reality.push({ id: a.uuid, level: 8, flow: "xtls-rprx-vision" }); break
      case "vless_ws":      buckets.vless_ws.push({ id: a.uuid, level: 8 }); break
      case "vless_grpc":    buckets.vless_grpc.push({ id: a.uuid, level: 8 }); break
      case "vmess":         buckets.vmess.push({ id: a.uuid, level: 8, alterId: 0 }); break
      case "vmess_ws":      buckets.vmess_ws.push({ id: a.uuid, level: 8, alterId: 0 }); break
      case "trojan":        buckets.trojan.push({ password: a.password }); break
      case "trojan_ws":     buckets.trojan_ws.push({ password: a.password }); break
    }
  }

  const inbounds = []

  if (buckets.vless.length) {
    inbounds.push({
      listen: "0.0.0.0", port: VLESS_PORT, protocol: "vless",
      settings: { clients: buckets.vless, decryption: "none" },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  if (buckets.vless_reality.length) {
    inbounds.push({
      listen: "0.0.0.0", port: REALITY_PORT, protocol: "vless",
      settings: { clients: buckets.vless_reality, decryption: "none" },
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

  if (buckets.vless_ws.length) {
    inbounds.push({
      listen: "0.0.0.0", port: VLESS_WS_PORT, protocol: "vless",
      settings: { clients: buckets.vless_ws, decryption: "none" },
      streamSettings: { network: "ws", security: "tls", tlsSettings, wsSettings: { path: "/vless-ws" } },
      sniffing: { enabled: true, destOverride: ["http", "tls"] },
    })
  }

  if (buckets.vless_grpc.length) {
    inbounds.push({
      listen: "0.0.0.0", port: VLESS_GRPC_PORT, protocol: "vless",
      settings: { clients: buckets.vless_grpc, decryption: "none" },
      streamSettings: { network: "grpc", security: "tls", tlsSettings, grpcSettings: { serviceName: "omnisni" } },
    })
  }

  if (buckets.vmess.length) {
    inbounds.push({
      listen: "0.0.0.0", port: VMESS_PORT, protocol: "vmess",
      settings: { clients: buckets.vmess },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
    })
  }

  if (buckets.vmess_ws.length) {
    inbounds.push({
      listen: "0.0.0.0", port: VMESS_WS_PORT, protocol: "vmess",
      settings: { clients: buckets.vmess_ws },
      streamSettings: { network: "ws", security: "tls", tlsSettings, wsSettings: { path: "/vmess-ws" } },
    })
  }

  if (buckets.trojan.length) {
    inbounds.push({
      listen: "0.0.0.0", port: TROJAN_PORT, protocol: "trojan",
      settings: { clients: buckets.trojan },
      streamSettings: { network: "tcp", security: "tls", tlsSettings },
    })
  }

  if (buckets.trojan_ws.length) {
    inbounds.push({
      listen: "0.0.0.0", port: TROJAN_WS_PORT, protocol: "trojan",
      settings: { clients: buckets.trojan_ws },
      streamSettings: { network: "ws", security: "tls", tlsSettings, wsSettings: { path: "/trojan-ws" } },
    })
  }

  // Shadowsocks (always present — uses a persistent password)
  const ssPassword = loadOrGenerateString("ss-password.txt", () => genPassword(16))
  inbounds.push({
    listen: "0.0.0.0", port: SS_PORT, protocol: "shadowsocks",
    settings: { method: "chacha20-ietf-poly1305", password: ssPassword, network: "tcp,udp" },
  })

  // Shadowsocks 2022
  const ss2022Key = loadOrGenerateString("ss2022-key.txt", () => genSS2022Key())
  inbounds.push({
    listen: "0.0.0.0", port: SS2022_PORT, protocol: "shadowsocks",
    settings: { method: "2022-blake3-aes-128-gcm", password: ss2022Key, network: "tcp,udp" },
  })

  return {
    log: { loglevel: "warning" },
    inbounds,
    outbounds: [
      { protocol: "freedom", tag: "direct" },
      { protocol: "blackhole", tag: "block" },
    ],
    routing: { rules: [{ type: "field", ip: ["geoip:private"], outboundTag: "block" }] },
  }
}

function loadOrGenerateString(filename, gen) {
  const p = path.join(DATA_DIR, filename)
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim()
  const val = gen()
  fs.writeFileSync(p, val)
  return val
}

// ─── sing-box config generation ──────────────────────────────────
function generateSingBoxConfig() {
  const accounts = store.active().filter(a =>
    a.protocol === "hysteria2" || a.protocol === "tuic" || a.protocol === "wireguard"
  )
  const wgKp = loadOrGenerateKeypair("wg-keypair.json")
  const certPath = path.join(DATA_DIR, "cert.pem")
  const keyPath = path.join(DATA_DIR, "key.pem")

  const hy2Users = []
  const tuicUsers = []
  const wgPeers = []

  for (const a of accounts) {
    if (a.protocol === "hysteria2") hy2Users.push({ name: a.uuid, password: a.password })
    else if (a.protocol === "tuic") tuicUsers.push({ uuid: a.uuid, password: a.password })
    else if (a.protocol === "wireguard") wgPeers.push({ public_key: a.username, allowed_ips: ["10.7.0.2/32"] })
  }

  const inbounds = [
    {
      type: "hysteria2", tag: "hy2-in",
      listen: "::", listen_port: HY2_PORT,
      users: hy2Users,
      tls: { enabled: true, certificate_path: certPath, key_path: keyPath },
    },
    {
      type: "tuic", tag: "tuic-in",
      listen: "::", listen_port: TUIC_PORT,
      users: tuicUsers,
      tls: { enabled: true, certificate_path: certPath, key_path: keyPath },
    },
    {
      type: "wireguard", tag: "wg-in",
      listen: "::", listen_port: WG_PORT,
      private_key: wgKp.privateKey,
      peers: wgPeers,
    },
  ]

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
  fs.writeFileSync(XRAY_CONFIG_PATH, JSON.stringify(generateXrayConfig(), null, 2))
  fs.writeFileSync(SINGBOX_CONFIG_PATH, JSON.stringify(generateSingBoxConfig(), null, 2))
}

function startProcess(name, binPath, args) {
  // Check binary exists before spawning to avoid unhandled ENOENT crash
  if (!fs.existsSync(binPath)) {
    console.log(`[omnisni] ${name} binary not found at ${binPath} — skipping`)
    return
  }
  try {
    const child = spawn(binPath, args, { stdio: "pipe", detached: true })
    // MUST handle 'error' event or Node crashes with unhandled emit
    child.on("error", (err) => {
      console.log(`[omnisni] ${name} process error: ${err.message}`)
    })
    child.on("exit", (code, signal) => {
      if (code !== 0 && code !== null) {
        console.log(`[omnisni] ${name} exited with code ${code}`)
      }
    })
    child.unref()
    console.log(`[omnisni] ${name} started (PID: ${child.pid})`)
  } catch (e) {
    console.log(`[omnisni] ${name} start failed: ${e.message}`)
  }
}

function restartProcesses() {
  try { execSync("pkill -f 'xray run'", { stdio: "pipe" }) } catch {}
  try { execSync("pkill -f 'sing-box run'", { stdio: "pipe" }) } catch {}

  startProcess("Xray", "/usr/local/bin/xray", ["run", "-config", XRAY_CONFIG_PATH])
  startProcess("sing-box", "/usr/local/bin/sing-box", ["run", "-config", SINGBOX_CONFIG_PATH])
}

// ─── Client config generation ────────────────────────────────────
function generateClientConfig(acct, sni) {
  const host = getServerHost()
  const uuid = acct.uuid
  const kp = loadOrGenerateKeypair("reality-keypair.json")
  const ssPassword = loadOrGenerateString("ss-password.txt", () => genPassword(16))
  const ss2022Key = loadOrGenerateString("ss2022-key.txt", () => genSS2022Key())
  const wgKp = loadOrGenerateKeypair("wg-keypair.json")

  return {
    v2ray: {
      shareUrl: `vless://${uuid}@${host}:${VLESS_PORT}?security=tls&encryption=none&type=tcp&fp=chrome&flow=xtls-rprx-vision&sni=${sni}&allowInsecure=1#OmniSNI-${sni}`,
    },
    reality: {
      shareUrl: `vless://${uuid}@${host}:${REALITY_PORT}?security=reality&sni=${REALITY_SNI}&fp=chrome&type=tcp&flow=xtls-rprx-vision&pbk=${kp.publicKey}&sid=${crypto.randomBytes(4).toString("hex")}&encryption=none#OmniSNI-Reality`,
    },
    vless_ws: {
      shareUrl: `vless://${uuid}@${host}:${VLESS_WS_PORT}?security=tls&encryption=none&type=ws&host=${sni}&path=%2Fvless-ws&sni=${sni}&fp=chrome&allowInsecure=1#OmniSNI-WS`,
    },
    vless_grpc: {
      shareUrl: `vless://${uuid}@${host}:${VLESS_GRPC_PORT}?security=tls&encryption=none&type=grpc&serviceName=omnisni&sni=${sni}&fp=chrome&allowInsecure=1#OmniSNI-gRPC`,
    },
    clash: {
      content: `# clash meta\nmixed-port: 7890\nmode: rule\nproxies:\n  - name: "OmniSNI-VLESS"\n    type: vless\n    server: ${host}\n    port: ${VLESS_PORT}\n    uuid: ${uuid}\n    network: tcp\n    udp: true\n    tls: true\n    flow: xtls-rprx-vision\n    servername: ${sni}\n    client-fingerprint: chrome\n    skip-cert-verify: true\nproxy-groups:\n  - name: PROXY\n    type: select\n    proxies: ["OmniSNI-VLESS", DIRECT]\nrules:\n  - GEOIP,private,DIRECT,no-resolve\n  - MATCH,PROXY\n`,
    },
    shadowsocks: {
      shareUrl: `ss://${Buffer.from(`chacha20-ietf-poly1305:${ssPassword}`).toString("base64")}@${host}:${SS_PORT}#OmniSNI-SS`,
    },
    shadowsocks_2022: {
      shareUrl: `ss://2022-blake3-aes-128-gcm:${ss2022Key}@${host}:${SS2022_PORT}#OmniSNI-SS2022`,
    },
    trojan: {
      shareUrl: `trojan://${acct.password}@${host}:${TROJAN_PORT}?security=tls&sni=${sni}&fp=chrome&type=tcp&allowInsecure=1#OmniSNI-Trojan`,
    },
    hysteria2: {
      shareUrl: `hysteria2://${acct.password}@${host}:${HY2_PORT}?insecure=1&sni=${sni}#OmniSNI-Hy2`,
    },
    tuic: {
      shareUrl: `tuic://${uuid}:${acct.password}@${host}:${TUIC_PORT}?sni=${sni}&congestion_control=bbr&alpn=h3#OmniSNI-TUIC`,
    },
    wireguard: {
      content: `[Interface]\nPrivateKey = ${generateKeypair().privateKey}\nAddress = 10.7.0.2/32\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = ${wgKp.publicKey}\nEndpoint = ${host}:${WG_PORT}\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 25\n`,
    },
    sing_box: {
      content: JSON.stringify({
        log: { level: "warning" },
        inbounds: [{ type: "mixed", tag: "in", listen: "127.0.0.1", listen_port: 2080 }],
        outbounds: [{
          type: "vless", tag: "out", server: host, server_port: VLESS_PORT,
          uuid, flow: "xtls-rprx-vision",
          tls: { enabled: true, server_name: sni, insecure: true, utls: { enabled: true, fingerprint: "chrome" } },
        }],
      }, null, 2),
    },
  }
}

// ─── API ─────────────────────────────────────────────────────────
const app = express()
app.use(express.json())

function auth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "")
  if (token !== ADMIN_TOKEN) return res.status(401).json({ error: "Unauthorized" })
  next()
}

// Health (no auth — used by Snapdeploy healthcheck)
app.get("/api/health", (req, res) => {
  const active = store.countActive()
  res.json({
    status: "ok",
    server: getServerHost(),
    vpn_port: VPN_PORT,
    api_port: API_PORT,
    protocols: SUPPORTED_PROTOCOLS.map(p => p.id),
    accounts: { active },
    reality_sni: REALITY_SNI,
    uptime: process.uptime(),
    version: "2.1.0",
  })
})

// Server info (no auth)
app.get("/api/info", (req, res) => {
  const kp = loadOrGenerateKeypair("reality-keypair.json")
  const wgKp = loadOrGenerateKeypair("wg-keypair.json")
  res.json({
    server: getServerHost(),
    vpn_port: VPN_PORT,
    protocols: SUPPORTED_PROTOCOLS,
    reality: { sni: REALITY_SNI, publicKey: kp.publicKey },
    wireguard: { publicKey: wgKp.publicKey, port: WG_PORT },
    version: "2.1.0",
  })
})

// Protocols (no auth)
app.get("/api/protocols", (req, res) => {
  res.json({ protocols: SUPPORTED_PROTOCOLS })
})

// Create account
app.post("/api/accounts", auth, (req, res) => {
  const { plan = "week", protocol = "vless", sni = "free.facebook.com" } = req.body
  const uuid = uuidv4()
  const username = "omnisni-" + crypto.randomBytes(4).toString("hex")
  const password = genPassword(16)
  const expiresAt = planToExpiry(plan)

  store.insert({
    uuid, username, password,
    protocol, plan,
    expires_at: expiresAt,
    created_at: new Date().toISOString(),
    revoked: false,
    bytes_in: 0, bytes_out: 0,
    last_used: null,
  })

  writeConfigs()
  restartProcesses()

  const acct = store.get(uuid)
  const configs = generateClientConfig(acct, sni)

  res.json({ uuid, username, password, protocol, server: getServerHost(), port: VPN_PORT, sni, plan, expiresAt, configs })
})

// List accounts
app.get("/api/accounts", auth, (req, res) => {
  const accounts = store.all().map(a => ({
    uuid: a.uuid, username: a.username, protocol: a.protocol, plan: a.plan,
    expires_at: a.expires_at, created_at: a.created_at, revoked: a.revoked,
    bytes_in: a.bytes_in, bytes_out: a.bytes_out, last_used: a.last_used,
  }))
  res.json({ accounts, count: accounts.length, protocols: SUPPORTED_PROTOCOLS.map(p => p.id) })
})

// Get account
app.get("/api/accounts/:uuid", auth, (req, res) => {
  const acct = store.get(req.params.uuid)
  if (!acct) return res.status(404).json({ error: "Not found" })
  res.json(acct)
})

// Revoke
app.delete("/api/accounts/:uuid", auth, (req, res) => {
  const ok = store.update(req.params.uuid, { revoked: true })
  if (!ok) return res.status(404).json({ error: "Not found" })
  writeConfigs()
  restartProcesses()
  res.json({ status: "ok", message: "Account revoked" })
})

// Generate config for existing account
app.post("/api/config", auth, (req, res) => {
  const { uuid, sni = "free.facebook.com" } = req.body
  const acct = store.get(uuid)
  if (!acct || acct.revoked) return res.status(404).json({ error: "Account not found or revoked" })
  const config = generateClientConfig(acct, sni)
  res.json({ uuid, sni, ...config })
})

// ─── Init ────────────────────────────────────────────────────────
function init() {
  console.log("[omnisni] Initializing VPN Server v2.1.0...")
  console.log("[omnisni] Protocols:", SUPPORTED_PROTOCOLS.map(p => p.id).join(", "))

  // Verify binaries exist
  try { execSync("/usr/local/bin/xray version", { stdio: "pipe" }); console.log("[omnisni] Xray binary OK") }
  catch { console.log("[omnisni] WARNING: Xray binary not found — TLS protocols won't work") }

  try { execSync("/usr/local/bin/sing-box version", { stdio: "pipe" }); console.log("[omnisni] sing-box binary OK") }
  catch { console.log("[omnisni] WARNING: sing-box binary not found — QUIC protocols won't work") }

  ensureSelfSignedCert()
  writeConfigs()
  restartProcesses()

  app.listen(API_PORT, "0.0.0.0", () => {
    console.log(`[omnisni] Management API listening on 0.0.0.0:${API_PORT}`)
    console.log(`[omnisni] Server host: ${getServerHost()}`)
    console.log(`[omnisni] Admin token: ${ADMIN_TOKEN ? "(set)" : "(default!)"}`)
  })
}

init()
