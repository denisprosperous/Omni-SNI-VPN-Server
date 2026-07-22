#!/bin/bash
# Set a static IP on Ubuntu Server (optional but recommended)
# Usage: sudo ./set-static-ip.sh 192.168.1.50 192.168.1.1

STATIC_IP="${1:?Usage: sudo ./set-static-ip.sh <IP> <GATEWAY> <DNS>}"
GATEWAY="${2:?Usage: sudo ./set-static-ip.sh <IP> <GATEWAY> <DNS>}"
DNS_SERVER="${3:-1.1.1.1}"

# Detect the network interface
IFACE=$(ip -o -4 route show to default | awk '{print $5}' | head -1)

if [ -z "$IFACE" ]; then
  echo "✗ Could not detect network interface"
  exit 1
fi

echo "Setting static IP on interface: $IFACE"
echo "  IP:      $STATIC_IP"
echo "  Gateway: $GATEWAY"
echo "  DNS:     $DNS_SERVER"
echo ""

# Backup existing config
cp /etc/netplan/*.yaml /etc/netplan/backup-$(date +%s).yaml 2>/dev/null || true

# Write new netplan config
cat > /etc/netplan/01-static-ip.yaml << EOF
network:
  version: 2
  ethernets:
    $IFACE:
      dhcp4: no
      addresses:
        - ${STATIC_IP}/24
      routes:
        - to: default
          via: ${GATEWAY}
      nameservers:
        addresses:
          - ${DNS_SERVER}
          - 8.8.8.8
EOF

# Apply
chmod 600 /etc/netplan/01-static-ip.yaml
netplan apply

echo "✓ Static IP configured. New IP: $STATIC_IP"
echo "  Reconnect via: ssh omnisni@$STATIC_IP"
