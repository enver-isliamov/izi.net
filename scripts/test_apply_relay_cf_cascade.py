#!/usr/bin/env python3
"""Unit tests for scripts/apply_relay_cf_cascade.py (stdlib only)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import apply_relay_cf_cascade as mod


def make_sample_config() -> dict:
    return {
        "inbounds": [{"tag": "relay-socks", "listen": "127.0.0.1", "port": 1080, "protocol": "socks"}],
        "outbounds": [
            {
                "tag": "cascade-exit",
                "protocol": "vless",
                "settings": {"vnext": [{"address": "127.0.0.1", "port": 2443, "users": [{"id": "old"}]}]},
            },
            {"tag": "direct", "protocol": "freedom"},
        ],
        "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "cascade-exit"}]},
    }


class ApplyRelayCfCascadeTest(unittest.TestCase):
    def test_restart_failure_rolls_back_and_returns_1(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = os.path.join(tmpdir, "config.json")
            original = make_sample_config()
            original_raw = json.dumps(original, indent=2) + "\n"
            with open(cfg_path, "w", encoding="utf-8") as fh:
                fh.write(original_raw)

            def fake_run(cmd, *args, **kwargs):
                if cmd[:3] == ["/usr/bin/xray", "run", "-test"]:
                    return subprocess.CompletedProcess(cmd, 0, "Configuration OK", "")
                if cmd == ["systemctl", "restart", "xray"]:
                    return subprocess.CompletedProcess(cmd, 1, "", "Job for xray.service failed")
                if cmd[:2] == ["journalctl", "-u"]:
                    return subprocess.CompletedProcess(cmd, 0, "journal line", "")
                raise AssertionError(f"unexpected subprocess command: {cmd}")

            with (
                mock.patch.object(sys, "argv", ["apply_relay_cf_cascade.py", "--config", cfg_path]),
                mock.patch.object(mod.shutil, "which", return_value="/usr/bin/xray"),
                mock.patch.object(mod.subprocess, "run", side_effect=fake_run),
                mock.patch.object(mod.time, "sleep"),
                mock.patch.object(mod, "rollback", wraps=mod.rollback) as rollback_spy,
            ):
                rc = mod.main()

            self.assertEqual(rc, 1)
            self.assertEqual(rollback_spy.call_count, 1)
            with open(cfg_path, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), original_raw)

    def test_run_probes_fails_closed_when_direct_ip_unavailable(self):
        def fake_curl(cmd, timeout=20):
            url = cmd[-1]
            if "--socks5-hostname" in cmd and "api.ipify.org" in url:
                return 0, "89.125.17.44\n200", ""
            return 1, "", "network unreachable"

        with mock.patch.object(mod, "run_curl", side_effect=fake_curl):
            self.assertFalse(mod.run_probes(1080))

    def test_run_probes_fails_when_socks_returns_relay_ip(self):
        def fake_curl(cmd, timeout=20):
            url = cmd[-1]
            if "--socks5-hostname" not in cmd and "api.ipify.org" in url:
                return 0, "104.143.201.3", ""
            if "--socks5-hostname" in cmd and "api.ipify.org" in url:
                return 0, "104.143.201.3\n200", ""
            return 0, "302", ""

        with mock.patch.object(mod, "run_curl", side_effect=fake_curl):
            self.assertFalse(mod.run_probes(1080))

    def test_run_probes_succeeds_with_exit_ip_and_ru_direct(self):
        def fake_curl(cmd, timeout=20):
            url = cmd[-1]
            if "--socks5-hostname" not in cmd and "api.ipify.org" in url:
                return 0, "104.143.201.3", ""
            if "--socks5-hostname" in cmd and "api.ipify.org" in url:
                return 0, "89.125.17.44\n200", ""
            if "--socks5-hostname" in cmd and "speed.cloudflare.com" in url:
                return 0, "200 65536", ""
            if "--socks5-hostname" in cmd and "ya.ru" in url:
                return 0, "302", ""
            return 1, "", "unexpected"

        with mock.patch.object(mod, "run_curl", side_effect=fake_curl):
            self.assertTrue(mod.run_probes(1080))

    def test_run_probes_fails_on_16kb_cap(self):
        def fake_curl(cmd, timeout=20):
            url = cmd[-1]
            if "--socks5-hostname" not in cmd and "api.ipify.org" in url:
                return 0, "104.143.201.3", ""
            if "--socks5-hostname" in cmd and "api.ipify.org" in url:
                return 0, "89.125.17.44\n200", ""
            if "--socks5-hostname" in cmd and "speed.cloudflare.com" in url:
                return 28, "200 8192", "Operation timed out"
            return 0, "302", ""

        with mock.patch.object(mod, "run_curl", side_effect=fake_curl):
            self.assertFalse(mod.run_probes(1080))

    def test_build_cf_ws_outbound_fingerprint_and_no_legacy_fields(self):
        ob_default = mod.build_cf_ws_outbound(
            "izinet.online", 443, mod.DEFAULT_UUID, "izinet.online", "izinet.online", "/izinet-ws"
        )
        self.assertEqual(ob_default["streamSettings"]["tlsSettings"]["fingerprint"], "firefox")

        with (
            mock.patch.object(sys, "argv", ["apply_relay_cf_cascade.py"]),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("CASCADE_WS_FINGERPRINT", None)
            parsed = mod.parse_args()
            self.assertEqual(parsed.fingerprint, "firefox")

        ob_ff = mod.build_cf_ws_outbound(
            "izinet.online", 443, mod.DEFAULT_UUID, "izinet.online", "izinet.online", "/izinet-ws", "firefox"
        )
        tls_ff = ob_ff["streamSettings"]["tlsSettings"]
        user_ff = ob_ff["settings"]["vnext"][0]["users"][0]
        self.assertEqual(tls_ff["fingerprint"], "firefox")
        self.assertNotIn("allowInsecure", tls_ff)
        self.assertNotIn("flow", user_ff)

        ob_none = mod.build_cf_ws_outbound(
            "izinet.online", 443, mod.DEFAULT_UUID, "izinet.online", "izinet.online", "/izinet-ws", "none"
        )
        self.assertNotIn("fingerprint", ob_none["streamSettings"]["tlsSettings"])

    def test_default_gcore_anycast_and_custom_host_sni_resolution(self):
        cleared_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("CASCADE_WS_")
        }
        with (
            mock.patch.dict(os.environ, cleared_env, clear=True),
            mock.patch.object(sys, "argv", ["apply_relay_cf_cascade.py"]),
        ):
            parsed = mod.parse_args()
            host, sni, ws_host, ws_path, port, uuid, _, fp, _ = mod.validate_args(parsed)
            self.assertEqual(host, "92.223.84.84")
            self.assertEqual(sni, "cdn.izinet.online")
            self.assertEqual(ws_host, "cdn.izinet.online")
            self.assertEqual(ws_path, "/izinet-ws")
            self.assertEqual(port, 443)
            self.assertEqual(uuid, mod.DEFAULT_UUID)
            self.assertEqual(fp, "firefox")
            ob = mod.build_cf_ws_outbound(host, port, uuid, sni, ws_host, ws_path, fp)
            self.assertEqual(ob["settings"]["vnext"][0]["address"], "92.223.84.84")
            self.assertEqual(ob["streamSettings"]["tlsSettings"]["serverName"], "cdn.izinet.online")
            self.assertEqual(ob["streamSettings"]["wsSettings"], {"path": "/izinet-ws", "host": "cdn.izinet.online"})

        with (
            mock.patch.dict(os.environ, cleared_env, clear=True),
            mock.patch.object(sys, "argv", ["apply_relay_cf_cascade.py", "--host", "example.cdn.net"]),
        ):
            parsed = mod.parse_args()
            host, sni, ws_host, *_ = mod.validate_args(parsed)
            self.assertEqual(host, "example.cdn.net")
            self.assertEqual(sni, "example.cdn.net")
            self.assertEqual(ws_host, "example.cdn.net")

        with (
            mock.patch.dict(os.environ, cleared_env, clear=True),
            mock.patch.object(sys, "argv", ["apply_relay_cf_cascade.py", "--host", "92.223.84.85"]),
        ):
            parsed = mod.parse_args()
            host, sni, ws_host, *_ = mod.validate_args(parsed)
            self.assertEqual(host, "92.223.84.85")
            self.assertEqual(sni, "cdn.izinet.online")
            self.assertEqual(ws_host, "cdn.izinet.online")


if __name__ == "__main__":
    unittest.main()
