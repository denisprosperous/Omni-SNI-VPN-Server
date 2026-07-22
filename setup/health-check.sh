#!/bin/bash
# Quick health check for OmniSNI VPN Server
# Usage: ./health-check.sh [VM_IP] [ADMIN_TOKEN]

VM_IP="${1:-localhost}"
ADMIN_TOKEN="${2:-omnisni-admin-change-me}"

echo "═══ OmniSNI VPN Server Health Check ═══"
echo "Server: $VM_IP"
echo ""

# 1. Check management API
echo "── Management API ──"
RESPONSE=$(curl -s -w "\n%{http_code}" "http://$VM_IP:3000/api/health" 2>/dev/null)
HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | sed '$d')

if [ "$HTTP_CODE" = "200" ]; then
  echo "  ✓ API is responding (HTTP 200)"
  echo "$BODY" | python3 -c "
import sys, json
d = json.load(sys.stdin)
print(f'  ✓ Status: {d.get(\"status\")}')
print(f'  ✓ Version: {d.get(\"version\")}')
print(f'  ✓ Protocols: {len(d.get(\"protocols\", []))} supported')
print(f'  ✓ Active accounts: {d.get(\"accounts\", {}).get(\"active\", 0)}')
print(f'  ✓ Uptime: {int(d.get(\"uptime\", 0))}s')
" 2>/dev/null
else
  echo "  ✗ API not responding (HTTP $HTTP_CODE)"
fi
echo ""

# 2. Check server info
echo "── Server Info ──"
curl -s "http://$VM_IP:3000/api/info" 2>/dev/null | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
    print(f'  ✓ Server: {d.get(\"server\")}')
    print(f'  ✓ VPN port: {d.get(\"vpn_port\")}')
    print(f'  ✓ Reality SNI: {d.get(\"reality\", {}).get(\"sni\")}')
    print(f'  ✓ Reality public key: {d.get(\"reality\", {}).get(\"publicKey\", \"\")[:20]}...')
    print(f'  ✓ WireGuard public key: {d.get(\"wireguard\", {}).get(\"publicKey\", \"\")[:20]}...')
    print()
    print('  Protocols supported:')
    for p in d.get('protocols', []):
        print(f'    {p[\"id\"]:20s} port {p[\"port\"]:5d} ({p[\"engine\"]})')
except:
    print('  ✗ Could not parse server info')
" 2>/dev/null
echo ""

# 3. Check if VPN ports are open
echo "── Port Check ──"
PORTS=("443:VLESS+TLS" "8443:Reality" "445:VLESS+WS" "444:VLESS+gRPC" "446:Trojan+TLS" "447:Trojan+WS" "8388:TUIC" "8389:Shadowsocks" "8390:SS2022" "8444:Hysteria2" "51820:WireGuard" "3000:API")

for entry in "${PORTS[@]}"; do
  PORT="${entry%%:*}"
  NAME="${entry##*:}"
  if timeout 2 bash -c "echo >/dev/tcp/$VM_IP/$PORT" 2>/dev/null; then
    echo "  ✓ Port $PORT ($NAME) — OPEN"
  else
    echo "  ✗ Port $PORT ($NAME) — CLOSED/BLOCKED"
  fi
done
echo ""

# 4. Test account creation
echo "── Test Account Creation ──"
ACCT_RESPONSE=$(curl -s -X POST "http://$VM_IP:3000/api/accounts" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"plan":"day","protocol":"vless","sni":"free.facebook.com"}' 2>/dev/null)

if echo "$ACCT_RESPONSE" | python3 -c "import sys,json; d=json.load(sys.stdin); print(f'  ✓ Account created: UUID={d[\"uuid\"][:8]}... protocol={d[\"protocol\"]}')" 2>/dev/null; then
  echo "  ✓ Account creation works"
else
  echo "  ✗ Account creation failed (check ADMIN_TOKEN)"
  echo "  Response: $(echo "$ACCT_RESPONSE" | head -c 200)"
fi
echo ""

echo "═══ Health Check Complete ═══"
