#!/usr/bin/env bash
# Install the reverse SSH tunnel exit -> relay for cascade.
# Run on the exit server (app host) as root.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT_DIR="/etc/systemd/system"
LOG_DIR="/var/log/izinet"

mkdir -p "$LOG_DIR"
chmod 750 "$LOG_DIR"

RELAY_HOST="${RELAY_HOST:-}"
RELAY_SSH_PORT="${RELAY_SSH_PORT:-48390}"
if [[ -z "$RELAY_HOST" ]]; then
  RELAY_LOOKUP="$(python3 - "$ROOT_DIR/.env" <<'PY' 2>/dev/null || true
import json, os, sys, urllib.parse, urllib.request
env = {}
env_path = sys.argv[1]
if os.path.exists(env_path):
    with open(env_path, encoding='utf-8') as f:
        for line in f:
            s = line.strip()
            if s and not s.startswith('#') and '=' in s:
                k, v = s.split('=', 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
host = (env.get('RELAY_HOST') or '').strip()
port = (env.get('RELAY_SSH_PORT') or '').strip()
if not host:
    base = (env.get('VITE_SUPABASE_URL') or '').rstrip('/')
    key = env.get('SUPABASE_SERVICE_ROLE_KEY') or env.get('VITE_SUPABASE_ANON_KEY') or ''
    skey = urllib.parse.quote(env.get('RELAY_SETTINGS_KEY') or 'RELAY_CASCADE', safe='')
    if base and key:
        req = urllib.request.Request(
            f'{base}/rest/v1/settings?select=value&key=eq.{skey}',
            headers={'apikey': key, 'Authorization': f'Bearer {key}'},
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            rows = json.loads(resp.read().decode())
        if rows and rows[0].get('value'):
            val = json.loads(rows[0]['value']) if isinstance(rows[0]['value'], str) else rows[0]['value']
            host = str((val or {}).get('ip') or '').strip()
            if not port and (val or {}).get('port'):
                port = str(val['port']).strip()
if host:
    print(f'{host} {port or 48390}')
PY
  )"
  if [[ -n "$RELAY_LOOKUP" ]]; then
    read -r RELAY_HOST RELAY_SSH_PORT <<< "$RELAY_LOOKUP"
    RELAY_SSH_PORT="${RELAY_SSH_PORT:-48390}"
  fi
fi

if [[ -z "$RELAY_HOST" ]]; then
  echo "WARN: RELAY_HOST не найден (env / .env / Supabase RELAY_CASCADE) — установка izinet-relay-tunnel пропущена."
  exit 0
fi

TMP_UNIT="$(mktemp)"
sed -e "s|<RELAY_IP>|${RELAY_HOST}|g" -e "s|-p 48390|-p ${RELAY_SSH_PORT}|g" \
  "$ROOT_DIR/deploy/relay-tunnel/izinet-relay-tunnel.service" > "$TMP_UNIT"
install -m 0644 "$TMP_UNIT" "$UNIT_DIR/izinet-relay-tunnel.service"
rm -f "$TMP_UNIT"

systemctl daemon-reload
systemctl enable --now izinet-relay-tunnel.service
sleep 2

echo "Relay tunnel installed."
systemctl --no-pager --full status izinet-relay-tunnel.service | sed -n '1,12p'
echo "=== Relay local port 2443 ==="
ssh -p "$RELAY_SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout=8 "root@${RELAY_HOST}" "ss -ltnp | grep 2443 || true" || true
