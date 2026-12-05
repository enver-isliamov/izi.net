#!/usr/bin/env bash
# Idempotent installer for the relay sync systemd timer.
# Run on the exit server (the app host) as root.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT_DIR="/etc/systemd/system"
LOG_DIR="/var/log/izinet"
CRON_BACKUP="/root/crontab.backup.$(date +%s)"

mkdir -p "$LOG_DIR"
chmod 750 "$LOG_DIR"

install -m 0644 "$ROOT_DIR/deploy/relay-sync/izinet-relay-sync.service" "$UNIT_DIR/izinet-relay-sync.service"
install -m 0644 "$ROOT_DIR/deploy/relay-sync/izinet-relay-sync.timer" "$UNIT_DIR/izinet-relay-sync.timer"
install -m 0644 "$ROOT_DIR/deploy/relay-sync/izinet-alert@.service" "$UNIT_DIR/izinet-alert@.service"

systemctl daemon-reload
systemctl enable --now izinet-relay-sync.timer

# Disable the old cron entry to avoid double runs. Backup before editing.
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -q 'sync_relay_clients.py'; then
    crontab -l > "$CRON_BACKUP" 2>/dev/null || true
    crontab -l 2>/dev/null | sed '/sync_relay_clients.py/s/^/#/' | crontab -
    echo "Old cron entry commented out; backup: $CRON_BACKUP"
  fi
fi

echo "Relay sync timer installed."
systemctl --no-pager --full status izinet-relay-sync.timer | sed -n '1,12p'
