#!/usr/bin/env bash
# Install the reverse SSH tunnel exit -> relay for cascade.
# Run on the exit server (app host) as root.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT_DIR="/etc/systemd/system"
LOG_DIR="/var/log/izinet"

mkdir -p "$LOG_DIR"
chmod 750 "$LOG_DIR"
install -m 0644 "$ROOT_DIR/deploy/relay-tunnel/izinet-relay-tunnel.service" "$UNIT_DIR/izinet-relay-tunnel.service"

systemctl daemon-reload
systemctl enable --now izinet-relay-tunnel.service
sleep 2

echo "Relay tunnel installed."
systemctl --no-pager --full status izinet-relay-tunnel.service | sed -n '1,12p'
echo "=== Relay local port 2443 ==="
ssh -p 48390 -o StrictHostKeyChecking=no -o ConnectTimeout=8 root@104.143.201.3 "ss -ltnp | grep 2443 || true"
