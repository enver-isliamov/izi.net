# Gemini & AI Studio Instructions — izinet

> Project: izinet VPN Management Platform (VLESS-Reality + Hysteria2 + Node.js/Express + React + Supabase)

## Key References:
- `AGENTS.md` (Main specification)
- `docs/ANTI_PATTERNS.md` (🚫 Реестр нерабочих методов и антипаттернов обхода блокировок — ЧИТАТЬ ОБЯЗАТЕЛЬНО)
- `docs/WORKING-CASCADE.md` (✅ Зафиксированная рабочая схема каскада — эталон от 27.12.2026)
- `docs/ARCHITECTURE.md` (System network & port routing)
- `docs/MULTI_AGENT_GUIDE.md` (Cross-agent protocol)
- `fix.md` (Fix log)

## Golden Directives:
1. **Preserve VPN Operations**: VLESS-Reality and Hysteria2 must remain functional 100% of the time.
2. **Anti-Patterns Registry**: Never re-suggest or revert to failed methods from `docs/ANTI_PATTERNS.md`. If a method fails, record it there immediately.
3. **Ports**: Port 443 is Xray/Reality (TCP) and Hysteria2 (UDP). Port 3443 is Nginx. Port 3005 is Express in Docker/Production (mapped from Nginx `proxy_pass 127.0.0.1:3005`), and Port 3000 is for AI Studio dev. NEVER hardcode `const PORT = 3000` (always use dynamic fallback to 3005 in production).
4. **Audit**: Log any fixes in `fix.md` and check off completed items in `Todo.md`.
5. **Ponytail (Minimalism & YAGNI)**: Follow `/skills/ponytail/` rules — smallest complete change, no bloat/over-engineering, standard library over new dependencies.
6. **Public Repo Only (`SEC-SANITIZE-001`)**: `izi.net` is ALWAYS a public GitHub repo (account cannot make it private). NEVER commit real server/CDN IPs, VM IDs (`VM-*`), CDN resource IDs, technical CDN CNAMEs (`<CDN_ORIGIN_CNAME>`), bypass alias subdomains (`cdn.*`), live UUIDs (including WS UUID), tokens, keys, or backup timestamps — store them only in Supabase (`settings`, `vpn_servers`), `.env`, or `/etc/izinet/cascade.env`. Use placeholders (`<RELAY_IP>`, `<EXIT_IP>`, `<CDN_ANYCAST_IP>`, `<CDN_ALIAS>`, `<WS_UUID>`) in docs and RFC 5737 / `*.example.test` in tests.
