#!/usr/bin/env python3
"""Apply RU-direct geo-routing on the Moscow relay.

Rules:
  geosite:category-ads-all -> block
  geosite:category-ru      -> direct (Moscow, never Amsterdam)
  geoip:ru / geoip:private -> direct
  everything else          -> cascade-exit (Amsterdam)

Run on relay as root. Idempotent: exits without restart if rules already match.
"""
import datetime
import json
import shutil
import subprocess
import sys

PATH = "/usr/local/etc/xray/config.json"

DNS = {
    "servers": ["77.88.8.8", "77.88.8.1", "8.8.8.8"],
    "queryStrategy": "UseIPv4",
}
ROUTING = {
    "domainStrategy": "IPIfNonMatch",
    "domainMatcher": "hybrid",
    "rules": [
        {"type": "field", "domain": ["geosite:category-ads-all"], "outboundTag": "block"},
        {"type": "field", "domain": ["geosite:category-ru"], "outboundTag": "direct"},
        {"type": "field", "ip": ["geoip:ru", "geoip:private"], "outboundTag": "direct"},
        {"type": "field", "network": "tcp,udp", "outboundTag": "cascade-exit"},
    ],
}


def main() -> int:
    cfg = json.load(open(PATH))
    if cfg.get("dns") == DNS and cfg.get("routing") == ROUTING:
        print("geo-routing already applied; no restart")
        return 0

    backup = f"{PATH}.bak.geo.{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(PATH, backup)
    print("backup:", backup)

    cfg["dns"] = DNS
    cfg["routing"] = ROUTING
    tmp = PATH + ".geo.new.json"
    json.dump(cfg, open(tmp, "w"), indent=2)
    subprocess.run(["xray", "run", "-test", "-config", tmp], check=True)
    shutil.move(tmp, PATH)
    subprocess.run(["systemctl", "restart", "xray"], check=True)
    subprocess.run(["sleep", "2"], check=True)
    print("xray:", subprocess.check_output(["systemctl", "is-active", "xray"], text=True).strip())
    print("geo-routing applied: RU -> direct, foreign -> cascade-exit")
    return 0


if __name__ == "__main__":
    sys.exit(main())
