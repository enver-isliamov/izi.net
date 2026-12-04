#!/usr/bin/env python3
"""
Синхронизация клиентов на relay (Москва) с exit-сервером.

Раньше список клиентов собирался только из x-ui.db и подписок, а общий UUID relay
(RELAY_CASCADE в таблице settings) в него не попадал. Каждые 5 минут скрипт
перезаписывал клиентов на relay и удалял UUID, который выдала настройка relay,
поэтому подключения отвергались.

Теперь:
  • общий UUID relay и IP relay берутся из RELAY_CASCADE (таблица settings);
  • IP relay не захардкожен: при смене relay через админку скрипт подхватит новый.
"""
import os
import sys
import json
import sqlite3
import urllib.request
import subprocess

RELAY_PORT = '48390'          # публичный SSH-порт relay (NAT → 22)
RELAY_USER = 'root'
DEFAULT_RELAY_HOST = '104.143.201.3'
ENV_FILE = '/opt/izinet/.env'
XUI_DB = '/opt/izinet/xui-db/x-ui.db'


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
        return None
    req = urllib.request.Request(f'{url_base}/rest/v1/{path}',
                                 headers={'apikey': key, 'Authorization': f'Bearer {key}'})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode())


def get_relay_settings(env):
    """Общий UUID и IP relay из настроек, которые пишет «Настроить relay»."""
    try:
        rows = supabase_get(env, 'settings?select=value&key=eq.RELAY_CASCADE')
        if not rows:
            return None
        v = rows[0].get('value')
        v = json.loads(v) if isinstance(v, str) else v
        if v and v.get('uuid') and v.get('ip'):
            return v
    except Exception as e:
        print(f'Error reading RELAY_CASCADE: {e}', file=sys.stderr)
    return None


def get_all_clients(env, relay_cfg):
    clients_dict = {}

    # 1. Клиенты из локальной x-ui.db (все inbound'ы exit)
    if os.path.exists(XUI_DB):
        try:
            conn = sqlite3.connect(XUI_DB)
            cur = conn.cursor()
            cur.execute('SELECT settings FROM inbounds')
            for row in cur.fetchall():
                try:
                    ib = json.loads(row[0])
                    for c in ib.get('clients', []):
                        cid = c.get('id')
                        if cid and c.get('enable', True):
                            clients_dict[cid] = {'id': cid, 'flow': 'xtls-rprx-vision',
                                                 'email': c.get('email', '') or 'xui_client'}
                except Exception:
                    pass
            conn.close()
        except Exception as e:
            print(f'Error reading x-ui.db: {e}', file=sys.stderr)

    # 2. Клиенты из подписок (Supabase)
    try:
        subs = supabase_get(env, 'subscriptions?select=*') or []
        for s in subs:
            status = s.get('status')
            is_valid = status in ['active', 'trial', 'limited'] or (
                s.get('expires_at') and s.get('expires_at') > '2026-11')
            if not is_valid:
                continue
            if s.get('v2ray_uuid'):
                uid = s['v2ray_uuid']
                clients_dict[uid] = {'id': uid, 'flow': 'xtls-rprx-vision',
                                     'email': f"sub_{s['id'][:8]}"}
            cfg = s.get('v2ray_config')
            if cfg:
                devs = json.loads(cfg) if isinstance(cfg, str) else cfg
                if isinstance(devs, list):
                    for d in devs:
                        duid = d.get('uuid')
                        if duid:
                            clients_dict[duid] = {'id': duid, 'flow': 'xtls-rprx-vision',
                                                  'email': d.get('email', '') or d.get('label', '')}
    except Exception as e:
        print(f'Error reading Supabase: {e}', file=sys.stderr)

    # 3. Общий UUID relay — обязательно, иначе настройка relay ломается через 5 минут
    if relay_cfg and relay_cfg.get('uuid'):
        u = relay_cfg['uuid']
        clients_dict[u] = {'id': u, 'flow': 'xtls-rprx-vision', 'email': 'relay_shared'}

    return list(clients_dict.values())


REMOTE_PY = (
    "import json, sys, subprocess; "
    "new_clients = json.loads(sys.stdin.read()); "
    "cfg_path = '/usr/local/etc/xray/config.json'; "
    "cfg = json.load(open(cfg_path)); "
    "inb = next((ib for ib in cfg.get('inbounds', []) if ib.get('port') == 10443), None); "
    "assert inb, 'Inbound 10443 not found'; "
    "curr_ids = sorted([c['id'] for c in inb.get('settings', {}).get('clients', []) if 'id' in c]); "
    "new_ids = sorted([c['id'] for c in new_clients if 'id' in c]); "
    "sys.exit(0) if curr_ids == new_ids else None; "
    "inb.setdefault('settings', {})['clients'] = new_clients; "
    "json.dump(cfg, open(cfg_path, 'w'), indent=2); "
    "subprocess.run(['systemctl', 'restart', 'xray'], check=True); "
    "print(f'Updated relay Xray: {len(curr_ids)} -> {len(new_ids)} clients')"
)


def sync_to_relay():
    env = get_env()
    relay_cfg = get_relay_settings(env)
    relay_host = (relay_cfg or {}).get('ip') or DEFAULT_RELAY_HOST
    clients = get_all_clients(env, relay_cfg)
    if not clients:
        print('No clients found, skipping sync', file=sys.stderr)
        return

    ssh_cmd = ['ssh', '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10',
               '-p', RELAY_PORT, f'{RELAY_USER}@{relay_host}', f'python3 -c "{REMOTE_PY}"']
    proc = subprocess.Popen(ssh_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    stdout, stderr = proc.communicate(input=json.dumps(clients))
    if stdout.strip():
        print(stdout.strip())
    if stderr.strip():
        print(stderr.strip(), file=sys.stderr)
    if proc.returncode != 0:
        print(f'Sync failed with code {proc.returncode}', file=sys.stderr)
        sys.exit(proc.returncode)
    if not stdout.strip():
        print(f'Sync OK: {len(clients)} clients in sync (relay {relay_host})')


if __name__ == '__main__':
    sync_to_relay()
