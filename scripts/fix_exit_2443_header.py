#!/usr/bin/env python3
"""Normalize exit inbound 2443 to Reality-compatible tcpSettings.header.type=none.

Reality + xtls-rprx-vision does not work with the TCP HTTP header:
the relay gets an HTTP response instead of a VLESS response, and
Xray reports "unexpected response version ... actually 72" (ASCII 'H').

The script is idempotent and creates a DB backup before changing anything.
Run on the exit host:
    python3 scripts/fix_exit_2443_header.py --restart
"""
import argparse
import datetime
import json
import os
import shutil
import sqlite3
import subprocess
import sys

DB = os.environ.get("XUI_DB_PATH", "/opt/izinet/xui-db/x-ui.db")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--restart", action="store_true", help="restart x3-ui after a change")
    args = parser.parse_args()

    if not os.path.exists(DB):
        print(f"db not found: {DB}")
        return 0

    backup = f"{DB}.bak.header.{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(DB, backup)
    con = sqlite3.connect(DB)
    row = con.execute("select id, stream_settings from inbounds where port=2443").fetchone()
    if not row:
        print("inbound 2443 not found; nothing to do")
        con.close()
        return 0

    inbound_id, raw = row
    stream = json.loads(raw or "{}")
    header = stream.setdefault("tcpSettings", {}).setdefault("header", {})
    old_type = str(header.get("type") or "none").lower()
    if old_type == "none":
        print("inbound 2443 already uses header.type=none")
        con.close()
        return 0

    header["type"] = "none"
    header.pop("request", None)
    header.pop("response", None)
    con.execute("update inbounds set stream_settings=? where id=?", (json.dumps(stream), inbound_id))
    con.commit()
    con.close()
    print(f"inbound {inbound_id}: header.type {old_type} -> none; backup: {backup}")

    if args.restart:
        subprocess.run(["docker", "restart", "x3-ui"], check=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
