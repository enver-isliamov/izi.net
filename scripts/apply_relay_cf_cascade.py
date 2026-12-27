#!/usr/bin/env python3
"""Switch Moscow relay cascade-exit outbound to CDN WS TLS.

Replaces only the outbound with tag "cascade-exit" in /usr/local/etc/xray/config.json,
keeping all inbounds, DNS, routing rules, direct and block outbounds untouched.

Parameters are resolved in order: CLI flags -> environment (CASCADE_WS_*) ->
env file (/etc/izinet/cascade.env by default) -> existing ws+tls cascade-exit outbound
in config.json (for idempotent re-runs on an already configured relay).

Idempotent: exits 0 without restarting Xray if cascade-exit already matches.
Validates the new config with `xray run -test` before replacing, keeps a timestamped
backup, and rolls back automatically if Xray fails to stay active or the foreign
SOCKS probe fails.

Run on the relay as root:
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

# SEC-SANITIZE-001: Никаких боевых IP, CDN-алиасов и UUID в публичном репозитории.
DEFAULT_CONFIG = "/usr/local/etc/xray/config.json"
DEFAULT_ENV_FILE = "/etc/izinet/cascade.env"
DEFAULT_HOST = ""
DEFAULT_SNI = ""
DEFAULT_WS_HOST = ""
DEFAULT_PORT = 443
DEFAULT_PATH = "/izinet-ws"
DEFAULT_UUID = ""
DEFAULT_FINGERPRINT = "firefox"
DEFAULT_SOCKS_PORT = 1080
DEFAULT_THROUGHPUT_URL = "https://speed.cloudflare.com/__down?bytes=65536"
DEFAULT_MIN_PROBE_BYTES = 65536

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
PATH_RE = re.compile(r"^/[A-Za-z0-9._~/-]{0,128}$")


ALLOWED_FINGERPRINTS = ("", "none", "chrome", "firefox", "safari", "ios", "edge")


def load_env_file(path: str) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path or not os.path.isfile(path):
        return env
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].strip()
                if "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip().strip('"').strip("'")
                if key:
                    env[key] = val
    except OSError as exc:
        print(f"warning: failed to read env file {path}: {exc}")
    return env


def extract_ws_tls_defaults(existing_outbound: dict | None) -> dict[str, str]:
    if not isinstance(existing_outbound, dict):
        return {}
    ss = existing_outbound.get("streamSettings") or {}
    if ss.get("network") != "ws" or ss.get("security") != "tls":
        return {}
    vnext = ((existing_outbound.get("settings") or {}).get("vnext") or [{}])[0]
    user = (vnext.get("users") or [{}])[0]
    tls = ss.get("tlsSettings") or {}
    ws = ss.get("wsSettings") or {}
    headers = ws.get("headers") or {}
    values = {
        "host": str(vnext.get("address") or "").strip(),
        "port": str(vnext.get("port") or "").strip(),
        "uuid": str(user.get("id") or "").strip(),
        "sni": str(tls.get("serverName") or "").strip(),
        "ws_host": str(ws.get("host") or headers.get("Host") or headers.get("host") or "").strip(),
        "ws_path": str(ws.get("path") or "").strip(),
        "fingerprint": str(tls.get("fingerprint") or "").strip(),
    }
    return {k: v for k, v in values.items() if v}


def parse_args():
    parser = argparse.ArgumentParser(
        description="Переключение outbound cascade-exit на VLESS + WS + TLS через CDN (CLI / env / /etc/izinet/cascade.env / текущий config.json)"
    )
    parser.add_argument("--config", default=os.environ.get("XRAY_CONFIG", DEFAULT_CONFIG))
    parser.add_argument("--env-file", dest="env_file", default=os.environ.get("CASCADE_ENV_FILE", DEFAULT_ENV_FILE))
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--sni", default=None)
    parser.add_argument("--ws-host", dest="ws_host", default=None)
    parser.add_argument("--path", default=None)
    parser.add_argument("--uuid", default=None)
    parser.add_argument(
        "--fingerprint",
        default=None,
        help="uTLS fingerprint (firefox, chrome, safari, ios, edge, none)",
    )
    parser.add_argument(
        "--direct-ip",
        dest="direct_ip",
        default=None,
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


def resolve_and_validate(
    args,
    existing_outbound: dict | None = None,
    file_env: dict[str, str] | None = None,
) -> tuple[str, str, str, str, int, str, int, str, str]:
    fenv = file_env or {}
    existing = extract_ws_tls_defaults(existing_outbound)

    def from_sources(cli_val, env_key: str) -> str:
        if cli_val is not None and str(cli_val).strip() != "":
            return str(cli_val).strip()
        env_val = (os.environ.get(env_key) or "").strip()
        if env_val:
            return env_val
        return (fenv.get(env_key) or "").strip()

    host = from_sources(args.host, "CASCADE_WS_HOST") or existing.get("host", "") or DEFAULT_HOST
    if not host:
        raise SystemExit(
            "Ошибка: не задан --host (укажите --host, CASCADE_WS_HOST, /etc/izinet/cascade.env "
            "или запустите на relay с уже настроенным ws+tls outbound cascade-exit)"
        )
    if any(ch.isspace() for ch in host):
        raise SystemExit("Ошибка: некорректный --host")

    explicit_sni = from_sources(args.sni, "CASCADE_WS_SNI")
    host_changed_to_domain = (
        args.host is not None
        and not is_ip_literal(host)
        and existing.get("host", "") != host
    )
    if explicit_sni:
        sni = explicit_sni
    elif not host_changed_to_domain and existing.get("sni"):
        sni = existing["sni"]
    elif not is_ip_literal(host):
        sni = host
    else:
        raise SystemExit(
            "Ошибка: при передаче IP в --host необходимо указать --sni "
            "(или CASCADE_WS_SNI / /etc/izinet/cascade.env)"
        )

    explicit_ws_host = from_sources(args.ws_host, "CASCADE_WS_HTTP_HOST")
    if explicit_ws_host:
        ws_host = explicit_ws_host
    elif args.host is None and args.sni is None and not explicit_sni and existing.get("ws_host"):
        ws_host = existing["ws_host"]
    else:
        ws_host = sni

    ws_path = from_sources(args.path, "CASCADE_WS_PATH") or existing.get("ws_path", "") or DEFAULT_PATH
    uuid = from_sources(args.uuid, "CASCADE_WS_UUID") or existing.get("uuid", "") or DEFAULT_UUID

    raw_port = from_sources(args.port, "CASCADE_WS_PORT") or existing.get("port", "") or str(DEFAULT_PORT)
    try:
        port = int(raw_port)
    except ValueError as exc:
        raise SystemExit("Ошибка: --port должен быть целым числом 1..65535") from exc

    if args.fingerprint is not None:
        fingerprint = str(args.fingerprint).strip().lower()
    else:
        fingerprint = (
            (os.environ.get("CASCADE_WS_FINGERPRINT") or "").strip().lower()
            or (fenv.get("CASCADE_WS_FINGERPRINT") or "").strip().lower()
            or existing.get("fingerprint", "").lower()
            or DEFAULT_FINGERPRINT
        )

    direct_ip = from_sources(args.direct_ip, "RELAY_DIRECT_IP")

    if not sni or any(ch.isspace() for ch in sni):
        raise SystemExit("Ошибка: некорректный --sni")
    if not ws_host or any(ch.isspace() for ch in ws_host):
        raise SystemExit("Ошибка: некорректный --ws-host")
    if not (1 <= port <= 65535):
        raise SystemExit("Ошибка: --port должен быть в диапазоне 1..65535")
    if not (1 <= args.socks_port <= 65535):
        raise SystemExit("Ошибка: --socks-port должен быть в диапазоне 1..65535")
    if not PATH_RE.match(ws_path):
        raise SystemExit("Ошибка: --path должен начинаться с '/' и не содержать пробелов/спецсимволов")
    if not uuid:
        raise SystemExit(
            "Ошибка: не задан --uuid (укажите --uuid, CASCADE_WS_UUID, /etc/izinet/cascade.env "
            "или запустите на relay с уже настроенным ws+tls outbound cascade-exit)"
        )
    if not UUID_RE.match(uuid):
        raise SystemExit("Ошибка: некорректный --uuid")
    if fingerprint not in ALLOWED_FINGERPRINTS:
        raise SystemExit(
            f"Ошибка: --fingerprint должен быть одним из {', '.join(fp or 'empty' for fp in ALLOWED_FINGERPRINTS)}"
        )
    if direct_ip and not is_ipv4(direct_ip):
        raise SystemExit("Ошибка: --direct-ip должен быть валидным IPv4 адресом")

    return host, sni, ws_host, ws_path, port, uuid, args.socks_port, fingerprint, direct_ip


def validate_args(args) -> tuple[str, str, str, str, int, str, int, str, str]:
    return resolve_and_validate(args)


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
    # CDN отдаёт валидный сертификат).
    # FIX-RELAY-CASCADE-003: firefox проходит ТСПУ к CDN WS с московского relay, тогда как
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
    config_path = args.config

    if not os.path.exists(config_path):
        print(f"ERROR: config not found: {config_path}", file=sys.stderr)
        return 1

    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    outbounds = cfg.setdefault("outbounds", [])
    existing_idx = next((idx for idx, ob in enumerate(outbounds) if ob.get("tag") == "cascade-exit"), None)
    existing = outbounds[existing_idx] if existing_idx is not None else None

    file_env = load_env_file(args.env_file)
    host, sni, ws_host, ws_path, port, uuid, socks_port, fingerprint, direct_ip = resolve_and_validate(
        args, existing_outbound=existing, file_env=file_env
    )

    rules = (cfg.get("routing") or {}).get("rules") or []
    if not any(rule.get("outboundTag") == "cascade-exit" for rule in rules):
        print("warning: no routing rule references outboundTag='cascade-exit'")

    desired = build_cf_ws_outbound(host, port, uuid, sni, ws_host, ws_path, fingerprint=fingerprint)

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
