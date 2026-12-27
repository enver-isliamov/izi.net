#!/usr/bin/env python3
"""Switch Moscow relay cascade-exit outbound to Cloudflare WS TLS.

Replaces only the outbound with tag "cascade-exit" in /usr/local/etc/xray/config.json,
keeping all inbounds, DNS, routing rules, direct and block outbounds untouched.

Idempotent: exits 0 without restarting Xray if cascade-exit already matches.
Validates the new config with `xray run -test` before replacing, keeps a timestamped
backup, and rolls back automatically if Xray fails to stay active or the foreign
SOCKS probe fails.

Run on the Moscow relay as root:
    python3 scripts/apply_relay_cf_cascade.py
"""
import argparse
import datetime
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import time

DEFAULT_CONFIG = "/usr/local/etc/xray/config.json"
DEFAULT_HOST = "92.223.84.84"
DEFAULT_SNI = "cdn.izinet.online"
DEFAULT_WS_HOST = "cdn.izinet.online"
DEFAULT_PORT = 443
DEFAULT_PATH = "/izinet-ws"
DEFAULT_UUID = "4a668db8-1558-4d46-9ff5-99487dc6632b"
DEFAULT_SOCKS_PORT = 1080
DEFAULT_THROUGHPUT_URL = "https://speed.cloudflare.com/__down?bytes=65536"
DEFAULT_MIN_PROBE_BYTES = 65536

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
PATH_RE = re.compile(r"^/[A-Za-z0-9._~/-]{0,128}$")


ALLOWED_FINGERPRINTS = ("", "none", "chrome", "firefox", "safari", "ios", "edge")


def parse_args():
    parser = argparse.ArgumentParser(
        description="Переключение outbound cascade-exit на VLESS + WS + TLS через CDN (по умолчанию Gcore Anycast 92.223.84.84 / cdn.izinet.online)"
    )
    parser.add_argument("--config", default=os.environ.get("XRAY_CONFIG", DEFAULT_CONFIG))
    parser.add_argument("--host", default=os.environ.get("CASCADE_WS_HOST", DEFAULT_HOST))
    parser.add_argument("--port", type=int, default=int(os.environ.get("CASCADE_WS_PORT", str(DEFAULT_PORT))))
    parser.add_argument("--sni", default=os.environ.get("CASCADE_WS_SNI", ""))
    parser.add_argument("--ws-host", dest="ws_host", default=os.environ.get("CASCADE_WS_HTTP_HOST", ""))
    parser.add_argument("--path", default=os.environ.get("CASCADE_WS_PATH", DEFAULT_PATH))
    parser.add_argument("--uuid", default=os.environ.get("CASCADE_WS_UUID", DEFAULT_UUID))
    parser.add_argument(
        "--fingerprint",
        default=os.environ.get("CASCADE_WS_FINGERPRINT", "firefox"),
        help="uTLS fingerprint (firefox, chrome, safari, ios, edge, none)",
    )
    parser.add_argument(
        "--direct-ip",
        dest="direct_ip",
        default=os.environ.get("RELAY_DIRECT_IP", ""),
        help="Явный IPv4 relay для проверки утечки в direct, если api.ipify.org/ifconfig.me недоступны",
    )
    parser.add_argument(
        "--throughput-url",
        dest="throughput_url",
        default=os.environ.get("CASCADE_THROUGHPUT_URL", DEFAULT_THROUGHPUT_URL),
        help="URL для проверки объёма ≥64КБ против 16КБ-лимита ТСПУ",
    )
    parser.add_argument(
        "--min-probe-bytes",
        dest="min_probe_bytes",
        type=int,
        default=int(os.environ.get("CASCADE_MIN_PROBE_BYTES", str(DEFAULT_MIN_PROBE_BYTES))),
        help="Минимум скачанных байт для throughput probe (0 — отключить)",
    )
    parser.add_argument(
        "--socks-port",
        dest="socks_port",
        type=int,
        default=int(os.environ.get("RELAY_SOCKS_PORT", str(DEFAULT_SOCKS_PORT))),
    )
    parser.add_argument("--force", action="store_true", help="Перезапустить и выполнить probe даже если конфиг совпадает")
    parser.add_argument("--skip-probe", dest="skip_probe", action="store_true", help="Пропустить живые curl-проверки")
    parser.add_argument("--no-restart", dest="no_restart", action="store_true", help="Не вызывать systemctl restart (для локальных тестов)")
    return parser.parse_args()


def is_ipv4(value: str) -> bool:
    try:
        ipaddress.IPv4Address(value.strip())
        return True
    except Exception:
        return False


def is_ip_literal(value: str) -> bool:
    try:
        ipaddress.ip_address(value.strip())
        return True
    except Exception:
        return False


def validate_args(args) -> tuple[str, str, str, str, int, str, int, str, str]:
    host = (args.host or "").strip()
    raw_sni = (args.sni or "").strip()
    if raw_sni:
        sni = raw_sni
    elif is_ip_literal(host):
        # IP literal cannot be used as TLS SNI; fall back to DEFAULT_SNI (cdn.izinet.online).
        sni = DEFAULT_SNI
    else:
        sni = host
    ws_host = (args.ws_host or "").strip() or (DEFAULT_WS_HOST if sni == DEFAULT_SNI else sni)
    ws_path = (args.path or "").strip()
    uuid = (args.uuid or "").strip()
    fingerprint = (getattr(args, "fingerprint", "firefox") or "").strip().lower()
    direct_ip = (getattr(args, "direct_ip", "") or "").strip()

    if not host or any(ch.isspace() for ch in host):
        raise SystemExit("Ошибка: некорректный --host")
    if not sni or any(ch.isspace() for ch in sni):
        raise SystemExit("Ошибка: некорректный --sni")
    if not ws_host or any(ch.isspace() for ch in ws_host):
        raise SystemExit("Ошибка: некорректный --ws-host")
    if not (1 <= args.port <= 65535):
        raise SystemExit("Ошибка: --port должен быть в диапазоне 1..65535")
    if not (1 <= args.socks_port <= 65535):
        raise SystemExit("Ошибка: --socks-port должен быть в диапазоне 1..65535")
    if not PATH_RE.match(ws_path):
        raise SystemExit("Ошибка: --path должен начинаться с '/' и не содержать пробелов/спецсимволов")
    if not UUID_RE.match(uuid):
        raise SystemExit("Ошибка: некорректный --uuid")
    if fingerprint not in ALLOWED_FINGERPRINTS:
        raise SystemExit(
            f"Ошибка: --fingerprint должен быть одним из {', '.join(fp or 'empty' for fp in ALLOWED_FINGERPRINTS)}"
        )
    if direct_ip and not is_ipv4(direct_ip):
        raise SystemExit("Ошибка: --direct-ip должен быть валидным IPv4 адресом")

    return host, sni, ws_host, ws_path, args.port, uuid, args.socks_port, fingerprint, direct_ip


def build_cf_ws_outbound(
    host: str,
    port: int,
    uuid: str,
    sni: str,
    ws_host: str,
    ws_path: str,
    fingerprint: str = "firefox",
) -> dict:
    # RELAY-CASCADE-002: Без flow (Vision запрещён для WS) и без allowInsecure (убран в Xray 26.11+,
    # Cloudflare отдаёт валидный сертификат).
    # FIX-RELAY-CASCADE-003: firefox проходит ТСПУ к Cloudflare WS с московского relay, тогда как
    # chrome/native Go TLS (PQ X25519MLKEM768) зависают по таймауту (Антипаттерн №14).
    tls_settings: dict = {
        "serverName": sni,
        "alpn": ["http/1.1"],
    }
    fp = (fingerprint or "").strip().lower()
    if fp and fp != "none":
        tls_settings["fingerprint"] = fp
    return {
        "tag": "cascade-exit",
        "protocol": "vless",
        "settings": {
            "vnext": [
                {
                    "address": host,
                    "port": port,
                    "users": [
                        {
                            "id": uuid,
                            "encryption": "none",
                        }
                    ],
                }
            ]
        },
        "streamSettings": {
            "network": "ws",
            "security": "tls",
            "tlsSettings": tls_settings,
            "wsSettings": {
                "path": ws_path,
                "host": ws_host,
            },
        },
    }


def run_curl(cmd: list[str], timeout: int = 20) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()


def detect_direct_ip() -> str:
    for url in ("https://api.ipify.org", "https://ifconfig.me/ip"):
        try:
            rc, out, err = run_curl(["curl", "-4", "-sS", "-m", "6", url], timeout=10)
            if rc == 0 and is_ipv4(out):
                return out
            print(f"warning: direct IP probe {url} failed (rc={rc}): {err or out}")
        except Exception as exc:
            print(f"warning: direct IP probe {url} exception: {exc}")
    return ""


def run_probes(
    socks_port: int,
    direct_ip_override: str = "",
    throughput_url: str = DEFAULT_THROUGHPUT_URL,
    min_probe_bytes: int = DEFAULT_MIN_PROBE_BYTES,
) -> bool:
    socks = f"127.0.0.1:{socks_port}"
    direct_ip = (direct_ip_override or "").strip() or detect_direct_ip()
    if direct_ip:
        print(f"direct relay IP: {direct_ip}")
    else:
        # FIX-RELAY-CASCADE-003: Fail closed — без baseline IP нельзя отличить рабочий каскад от утечки в direct.
        print(
            "ERROR: direct relay IP baseline unavailable; refusing to mark cascade verified "
            "(pass --direct-ip <IP> or --skip-probe)"
        )
        return False

    try:
        rc, out, err = run_curl(
            ["curl", "-4", "-sS", "-m", "15", "-w", "\n%{http_code}", "--socks5-hostname", socks, "https://api.ipify.org"],
            timeout=20,
        )
        lines = out.splitlines()
        http_code = lines[-1].strip() if lines else "000"
        body = "\n".join(lines[:-1]).strip() if len(lines) > 1 else ""
        print(f"foreign probe via {socks}: HTTP={http_code} BODY={body}")
        if err:
            print(f"foreign probe stderr: {err}")
        if rc != 0 or http_code != "200" or not is_ipv4(body):
            print("ERROR: foreign probe failed (expected HTTP 200 and valid IPv4)")
            return False
        if body == direct_ip:
            print(f"ERROR: foreign probe returned relay IP ({body}), cascade is not routing via exit")
            return False
    except Exception as exc:
        print(f"ERROR: foreign probe exception: {exc}")
        return False

    if min_probe_bytes > 0:
        # FIX-RELAY-CASCADE-005: 12-байтный api.ipify.org проходит даже при 16КБ-лимите ТСПУ (Антипаттерн №15).
        try:
            rc, out, err = run_curl(
                [
                    "curl", "-4", "-sS", "-m", "15",
                    "--socks5-hostname", socks,
                    "-o", "/dev/null",
                    "-w", "%{http_code} %{size_download}",
                    throughput_url,
                ],
                timeout=20,
            )
            parts = out.split()
            tp_code = parts[0] if parts else "000"
            try:
                tp_bytes = int(float(parts[1])) if len(parts) > 1 else 0
            except ValueError:
                tp_bytes = 0
            print(f"throughput probe via {socks}: HTTP={tp_code} bytes={tp_bytes} (min={min_probe_bytes})")
            if err:
                print(f"throughput probe stderr: {err}")
            if rc != 0 or tp_code != "200" or tp_bytes < min_probe_bytes:
                print(
                    f"ERROR: throughput probe failed ({tp_bytes} < {min_probe_bytes} bytes) "
                    "— possible 16KB TSPU cap (Anti-Pattern 15)"
                )
                return False
        except Exception as exc:
            print(f"ERROR: throughput probe exception: {exc}")
            return False

    try:
        rc, code, err = run_curl(
            ["curl", "-4", "-sS", "-m", "10", "-o", "/dev/null", "-w", "%{http_code}", "--socks5-hostname", socks, "https://ya.ru"],
            timeout=15,
        )
        print(f"RU-direct probe via {socks}: HTTP={code}")
        if err:
            print(f"RU-direct probe stderr: {err}")
        if rc != 0 or code not in ("200", "301", "302"):
            print(f"warning: RU-direct probe returned HTTP={code} (expected 200/301/302)")
    except Exception as exc:
        print(f"warning: RU-direct probe exception: {exc}")

    return True


def rollback(backup_path: str, config_path: str) -> None:
    print(f"rolling back {config_path} from {backup_path}", file=sys.stderr)
    shutil.copy2(backup_path, config_path)
    subprocess.run(["systemctl", "restart", "xray"], check=False)
    time.sleep(2)
    journal = subprocess.run(
        ["journalctl", "-u", "xray", "-n", "25", "--no-pager"],
        capture_output=True,
        text=True,
    )
    if journal.stdout:
        print("--- xray journal (last 25 lines) ---", file=sys.stderr)
        print(journal.stdout.strip(), file=sys.stderr)


def main() -> int:
    args = parse_args()
    host, sni, ws_host, ws_path, port, uuid, socks_port, fingerprint, direct_ip = validate_args(args)
    config_path = args.config

    if not os.path.exists(config_path):
        print(f"ERROR: config not found: {config_path}", file=sys.stderr)
        return 1

    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    rules = (cfg.get("routing") or {}).get("rules") or []
    if not any(rule.get("outboundTag") == "cascade-exit" for rule in rules):
        print("warning: no routing rule references outboundTag='cascade-exit'")

    desired = build_cf_ws_outbound(host, port, uuid, sni, ws_host, ws_path, fingerprint=fingerprint)
    outbounds = cfg.setdefault("outbounds", [])
    existing_idx = next((idx for idx, ob in enumerate(outbounds) if ob.get("tag") == "cascade-exit"), None)
    existing = outbounds[existing_idx] if existing_idx is not None else None

    already_matches = existing == desired
    if already_matches and not args.force:
        print("cascade-exit already matches desired CDN WS config; no restart")
        return 0

    backup_path = f"{config_path}.bak.cfws.{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    tmp_path = f"{config_path}.cfws.new.json"

    if not already_matches:
        if existing_idx is not None:
            outbounds[existing_idx] = desired
        else:
            outbounds.insert(0, desired)

        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, indent=2, ensure_ascii=False)
            fh.write("\n")

        xray_bin = shutil.which("xray")
        if xray_bin:
            test_proc = subprocess.run([xray_bin, "run", "-test", "-config", tmp_path], capture_output=True, text=True)
            if test_proc.returncode != 0:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
                print("ERROR: xray run -test failed; config untouched", file=sys.stderr)
                if test_proc.stdout:
                    print(test_proc.stdout.strip(), file=sys.stderr)
                if test_proc.stderr:
                    print(test_proc.stderr.strip(), file=sys.stderr)
                return 1
        elif args.no_restart:
            print("xray binary not found; skipping xray run -test due to --no-restart")
        else:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
            print("ERROR: xray binary not found; cannot validate config", file=sys.stderr)
            return 1

        shutil.copy2(config_path, backup_path)
        os.replace(tmp_path, config_path)
        print(f"backup: {backup_path}")
        print(f"updated cascade-exit -> vless ws+tls {host}:{port}{ws_path} (sni={sni}, ws_host={ws_host}, fp={fingerprint or 'none'})")
    else:
        shutil.copy2(config_path, backup_path)
        print("cascade-exit already matches; proceeding due to --force")

    if args.no_restart:
        print("skipping systemctl restart and probes (--no-restart)")
        return 0

    # FIX-RELAY-CASCADE-003: не падать по check=True до rollback(), иначе relay останется с новым конфигом и упавшим xray.
    restart_proc = subprocess.run(
        ["systemctl", "restart", "xray"],
        capture_output=True,
        text=True,
        check=False,
    )
    if restart_proc.returncode != 0:
        print(f"ERROR: systemctl restart xray failed (exit {restart_proc.returncode})", file=sys.stderr)
        if restart_proc.stderr:
            print(restart_proc.stderr.strip(), file=sys.stderr)
        rollback(backup_path, config_path)
        return 1

    time.sleep(2)
    active = subprocess.run(["systemctl", "is-active", "xray"], capture_output=True, text=True).stdout.strip()
    print(f"xray status: {active}")
    if active != "active":
        rollback(backup_path, config_path)
        return 1

    if args.skip_probe:
        print("skipping live probes (--skip-probe)")
        return 0

    if not run_probes(
        socks_port,
        direct_ip_override=direct_ip,
        throughput_url=args.throughput_url,
        min_probe_bytes=args.min_probe_bytes,
    ):
        rollback(backup_path, config_path)
        return 1

    print("CDN WS cascade is active and verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
