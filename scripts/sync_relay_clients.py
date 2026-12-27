#!/usr/bin/env python3
"""
Синхронизация клиентов на relay (Москва) с exit-сервером.

Правила:
  • общий UUID relay и IP relay берутся из RELAY_CASCADE (таблица settings);
  • если настройки не прочитаны — sync НЕ трогает relay (иначе общий UUID удаляется);
  • список клиентов всегда содержит relay_shared;
  • одновременные запуски блокируются flock;
  • каждое событие пишется JSON-строкой в stdout/stderr.
"""
import datetime
import fcntl
import json
import os
import sqlite3
import subprocess
import sys
import urllib.parse
import urllib.request

RELAY_PORT = '48390'          # публичный SSH-порт relay (NAT → 22)
RELAY_USER = 'root'
ENV_FILE = '/opt/izinet/.env'
XUI_DB = '/opt/izinet/xui-db/x-ui.db'
LOCK_FILE = '/var/lock/izinet-relay-sync.lock'
RELAY_SETTINGS_KEY = os.environ.get('RELAY_SETTINGS_KEY', 'RELAY_CASCADE')


def log(event, level='info', **fields):
    payload = {'ts': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'level': level, 'event': event}
    payload.update(fields)
    line = json.dumps(payload, ensure_ascii=False)
    if level in ('warn', 'error'):
        print(line, file=sys.stderr)
    else:
        print(line)


def get_env():
    env = {}
    if os.path.exists(ENV_FILE):
        with open(ENV_FILE) as f:
            for line in f:
                line = line.strip()
                if '=' in line and not line.startswith('#'):
                    k, v = line.split('=', 1)
                    env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def supabase_get(env, path):
    url_base = env.get('VITE_SUPABASE_URL', '').rstrip('/')
    key = env.get('SUPABASE_SERVICE_ROLE_KEY', env.get('VITE_SUPABASE_ANON_KEY', ''))
    if not url_base or not key:
        raise RuntimeError('VITE_SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY не заданы')
    req = urllib.request.Request(
        f'{url_base}/rest/v1/{path}',
        headers={'apikey': key, 'Authorization': f'Bearer {key}'},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode())


def get_relay_settings(env):
    """Общий UUID и IP relay из настроек, которые пишет «Настроить relay»."""
    key = urllib.parse.quote(RELAY_SETTINGS_KEY, safe='')
    rows = supabase_get(env, f'settings?select=value&key=eq.{key}')
    if not rows:
        return None
    value = rows[0].get('value')
    value = json.loads(value) if isinstance(value, str) else value
    if value and value.get('uuid') and value.get('ip'):
        return value
    return None


def subscription_active(sub):
    status = sub.get('status')
    if status not in ('active', 'trial', 'limited'):
        return False
    expires = sub.get('expires_at')
    if not expires:
        return True
    try:
        value = str(expires).replace('Z', '+00:00')
        parsed = datetime.datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=datetime.timezone.utc)
        return parsed > datetime.datetime.now(datetime.timezone.utc)
    except Exception:
        return False


def get_all_clients(env, relay_cfg):
    clients = {}
    emails = set()

    def add(uid, email, flow='xtls-rprx-vision'):
        if not uid or uid in clients:
            return
        base = (email or f'client_{str(uid)[:8]}').strip() or f'client_{str(uid)[:8]}'
        candidate = base
        suffix = 2
        while candidate in emails:
            candidate = f'{base}_{suffix}'
            suffix += 1
        emails.add(candidate)
        clients[uid] = {'id': uid, 'flow': flow or 'xtls-rprx-vision', 'email': candidate}

    # 1. Клиенты из локальной x-ui.db (все inbound'ы exit)
    if os.path.exists(XUI_DB):
        try:
            conn = sqlite3.connect(f'file:{XUI_DB}?mode=ro', uri=True, timeout=5)
            cur = conn.cursor()
            cur.execute('SELECT settings FROM inbounds')
            for row in cur.fetchall():
                try:
                    inbound = json.loads(row[0])
                    for client in inbound.get('clients', []):
                        if client.get('enable', True) is False:
                            continue
                        add(client.get('id'), client.get('email', ''), client.get('flow', 'xtls-rprx-vision'))
                except Exception as exc:
                    log('sync.relay.client_parse_error', level='warn', error=str(exc))
            conn.close()
        except Exception as exc:
            log('sync.relay.db_error', level='warn', error=str(exc))

    # 2. Клиенты из подписок (Supabase)
    try:
        subs = supabase_get(env, 'subscriptions?select=*') or []
        for sub in subs:
            if not subscription_active(sub):
                continue
            if sub.get('v2ray_uuid'):
                add(sub['v2ray_uuid'], f"sub_{str(sub.get('id', ''))[:8]}")
            cfg = sub.get('v2ray_config')
            if cfg:
                devices = json.loads(cfg) if isinstance(cfg, str) else cfg
                if isinstance(devices, list):
                    for device in devices:
                        add(device.get('uuid'), device.get('email') or device.get('label') or '')
    except Exception as exc:
        log('sync.relay.supabase_error', level='warn', error=str(exc))

    # 3. Общий UUID relay — обязателен, иначе настройка relay ломается через 5 минут
    if relay_cfg and relay_cfg.get('uuid'):
        add(relay_cfg['uuid'], 'relay_shared')

    return list(clients.values())


REMOTE_PY = (
    "import json, sys, os, subprocess; "
    "new_clients = json.loads(sys.stdin.read()); "
    "cfg_path = '/usr/local/etc/xray/config.json'; "
    "cfg = json.load(open(cfg_path)); "
    "inb = next((ib for ib in cfg.get('inbounds', []) if ib.get('port') == 10443), None); "
    "assert inb, 'Inbound 10443 not found'; "
    "assert new_clients, 'Empty client list'; "
    "assert any(c.get('email') == 'relay_shared' for c in new_clients), 'relay_shared missing'; "
    "curr_ids = sorted([c['id'] for c in inb.get('settings', {}).get('clients', []) if 'id' in c]); "
    "new_ids = sorted([c['id'] for c in new_clients if 'id' in c]); "
    "sys.exit(0) if curr_ids == new_ids else None; "
    "inb.setdefault('settings', {})['clients'] = new_clients; "
    "tmp = cfg_path + '.tmp'; "
    "json.dump(cfg, open(tmp, 'w'), indent=2); "
    "os.replace(tmp, cfg_path); "
    "subprocess.run(['systemctl', 'restart', 'xray'], check=True); "
    "print(f'Updated relay Xray: {len(curr_ids)} -> {len(new_ids)} clients')"
)


def sync_to_relay():
    env = get_env()
    relay_cfg = get_relay_settings(env)

    if relay_cfg is None:
        log('sync.relay.abort', level='error', reason='RELAY_CASCADE missing; relay not touched')
        return 1

    relay_host = (relay_cfg.get('ip') or '').strip()
    relay_port = str(relay_cfg.get('port') or os.environ.get('RELAY_SSH_PORT') or RELAY_PORT).strip()
    if not relay_host:
        log('sync.relay.abort', level='error', reason='RELAY_CASCADE.ip missing; relay not touched')
        return 1

    clients = get_all_clients(env, relay_cfg)
    if not clients or not any(c.get('email') == 'relay_shared' for c in clients):
        log('sync.relay.abort', level='error', reason='relay_shared missing; relay not touched')
        return 1

    ssh_cmd = [
        'ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10',
        '-p', relay_port, f'{RELAY_USER}@{relay_host}', f'python3 -c "{REMOTE_PY}"',
    ]
    proc = subprocess.Popen(
        ssh_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    stdout, stderr = proc.communicate(input=json.dumps(clients))

    if stdout.strip():
        log('sync.relay.stdout', detail=stdout.strip())
    if stderr.strip():
        log('sync.relay.stderr', level='warn', detail=stderr.strip())
    if proc.returncode != 0:
        log('sync.relay.failed', level='error', code=proc.returncode, clients=len(clients), relay=relay_host)
        return proc.returncode

    log('sync.relay.done', clients=len(clients), relay=relay_host)
    return 0


def main():
    os.makedirs(os.path.dirname(LOCK_FILE), exist_ok=True)
    lock = open(LOCK_FILE, 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log('sync.relay.skip', level='warn', reason='another sync is running')
        return 0

    try:
        return sync_to_relay()
    finally:
        try:
            fcntl.flock(lock, fcntl.LOCK_UN)
        finally:
            lock.close()


if __name__ == '__main__':
    sys.exit(main())
