#!/usr/bin/env python3
"""Ensure relay gRPC/XHTTP/WS inbounds + haproxy SNI routes.

Run on the relay as root. Idempotent:
  - creates a self-signed cert for izinet.online if missing;
  - adds relay-grpc 10444, relay-xhttp 10445, relay-ws 10446;
  - adds haproxy SNI routes for www.microsoft.com / www.samsung.com / izinet.online;
  - only restarts xray/haproxy when something changed.

Note: relay-ws uses a self-signed cert, so client links need allowInsecure=1
(Hiddify/sing-box) or pinned cert. gRPC/XHTTP/Reality do not need it.
"""
import datetime
import json
import os
import shutil
import subprocess

PATH = "/usr/local/etc/xray/config.json"
HAPROXY = "/etc/haproxy/haproxy.cfg"
CERT_DIR = "/etc/xray/certs"
CERT = f"{CERT_DIR}/izinet.online.crt"
KEY = "/etc/xray/certs/izinet.online" + ".key"


def ensure_cert():
    os.makedirs(CERT_DIR, exist_ok=True)
    if os.path.exists(CERT) and os.path.exists(KEY):
        return False
    subprocess.run([
        "openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "3650",
        "-keyout", KEY, "-out", CERT, "-subj", "/CN=izinet.online",
        "-addext", "subjectAltName=DNS:izinet.online",
    ], check=True)
    os.chmod(KEY, 0o600)
    print("generated cert:", CERT)
    return True


def ensure_inbounds():
    cfg = json.load(open(PATH))
    base = next((i for i in cfg.get("inbounds", []) if i.get("port") == 10443), None)
    if not base:
        raise SystemExit("relay-in 10443 not found")
    clients = base["settings"]["clients"]
    relay = next((c for c in clients if c.get("email") == "relay_shared"), clients[0])
    rs = base["streamSettings"]["realitySettings"]
    priv = rs["privateKey"]
    sid = rs["shortIds"][0]
    relay_client = {"id": relay["id"], "email": relay.get("email", "relay_shared")}

    desired = [
        {
            "tag": "relay-grpc", "listen": "127.0.0.1", "port": 10444, "protocol": "vless",
            "settings": {"clients": [relay_client], "decryption": "none"},
            "streamSettings": {
                "network": "grpc", "security": "reality", "grpcSettings": {"serviceName": "link"},
                "realitySettings": {"show": False, "dest": "www.microsoft.com:443", "xver": 0,
                                     "serverNames": ["www.microsoft.com"], "privateKey": priv, "shortIds": [sid]},
            },
            "sniffing": {"enabled": True, "destOverride": ["http", "tls"]},
        },
        {
            "tag": "relay-xhttp", "listen": "127.0.0.1", "port": 10445, "protocol": "vless",
            "settings": {"clients": [relay_client], "decryption": "none"},
            "streamSettings": {
                "network": "xhttp", "security": "reality",
                "xhttpSettings": {"path": "/xhttp", "host": "www.samsung.com", "mode": "auto"},
                "realitySettings": {"show": False, "dest": "www.samsung.com:443", "xver": 0,
                                     "serverNames": ["www.samsung.com"], "privateKey": priv, "shortIds": [sid]},
            },
            "sniffing": {"enabled": True, "destOverride": ["http", "tls"]},
        },
        {
            "tag": "relay-ws", "listen": "127.0.0.1", "port": 10446, "protocol": "vless",
            "settings": {"clients": [relay_client], "decryption": "none"},
            "streamSettings": {
                "network": "ws", "security": "tls", "wsSettings": {"path": "/izinet-ws"},
                "tlsSettings": {"alpn": ["http/1.1"], "certificates": [{"certificateFile": CERT, "keyFile": KEY}]},
            },
            "sniffing": {"enabled": True, "destOverride": ["http", "tls"]},
        },
        {
            "tag": "relay-socks", "listen": "127.0.0.1", "port": 1080, "protocol": "socks",
            "settings": {"auth": "noauth", "udp": True, "ip": "127.0.0.1"},
        },
    ]
    changed = False
    for item in desired:
        existing = next((i for i in cfg.get("inbounds", []) if i.get("tag") == item["tag"]), None)
        if existing != item:
            cfg["inbounds"] = [i for i in cfg.get("inbounds", []) if i.get("tag") != item["tag"]]
            cfg["inbounds"].append(item)
            changed = True
    if not changed:
        print("relay inbounds already present")
        return False
    backup = f"{PATH}.bak.multi.{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(PATH, backup)
    tmp = PATH + ".multi.new.json"
    json.dump(cfg, open(tmp, "w"), indent=2)
    subprocess.run(["xray", "run", "-test", "-config", tmp], check=True)
    shutil.move(tmp, PATH)
    subprocess.run(["systemctl", "restart", "xray"], check=True)
    subprocess.run(["sleep", "2"], check=True)
    print("xray restarted; backup:", backup)
    return True


def ensure_haproxy():
    text = open(HAPROXY).read()
    changed = False
    if "is_grpc" not in text:
        text = text.replace(
            "    acl is_tls_raw req.payload(0,1) -m bin 16\n",
            "    acl is_tls_raw req.payload(0,1) -m bin 16\n"
            "    acl is_grpc req.ssl_sni -i www.microsoft.com\n"
            "    acl is_xhttp req.ssl_sni -i www.samsung.com\n"
            "    acl is_ws req.ssl_sni -i izinet.online\n",
            1,
        )
        text = text.replace(
            "    use_backend bk_reality if is_tls || is_tls_raw\n",
            "    use_backend bk_grpc if is_grpc\n"
            "    use_backend bk_xhttp if is_xhttp\n"
            "    use_backend bk_ws if is_ws\n"
            "    use_backend bk_reality if is_tls || is_tls_raw\n",
            1,
        )
        changed = True
    if "backend bk_grpc" not in text:
        text += """
backend bk_grpc
    mode tcp
    timeout server 2h
    server local_grpc 127.0.0.1:10444

backend bk_xhttp
    mode tcp
    timeout server 2h
    server local_xhttp 127.0.0.1:10445

backend bk_ws
    mode tcp
    timeout server 2h
    server local_ws 127.0.0.1:10446
"""
        changed = True
    if not changed:
        print("haproxy routes already present")
        return False
    backup = f"{HAPROXY}.bak.multi.{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(HAPROXY, backup)
    open(HAPROXY, "w").write(text)
    subprocess.run(["haproxy", "-c", "-f", HAPROXY], check=True)
    subprocess.run(["systemctl", "reload", "haproxy"], check=True)
    print("haproxy reloaded; backup:", backup)
    return True


if __name__ == "__main__":
    ensure_cert()
    ensure_inbounds()
    ensure_haproxy()
    print("multiprotocol relay setup complete")
