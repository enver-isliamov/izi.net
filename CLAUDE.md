# Claude Code Instructions — izinet

> You are working on the **izinet** project (modular VPN service platform with VLESS-Reality & Hysteria2).
> **Primary Rule:** NEVER break VLESS, Hysteria2, billing, or existing features.

## 📖 Mandatory Reading Before Any Task:
1. `AGENTS.md` — Single source of truth for architectural guidelines and security rules.
2. `docs/ANTI_PATTERNS.md` — 🚫 Registry of failed methods & anti-patterns (MANDATORY: never re-propose).
3. `docs/WORKING-CASCADE.md` — ✅ Frozen working cascade baseline (27.12.2026: Gcore CDN Anycast `<CDN_ANYCAST_IP>` / `<CDN_ALIAS>`, `fp=firefox`).
4. `docs/ARCHITECTURE.md` — Network layout (Xray 443 ⇄ Nginx 3443 ⇄ Hysteria2 UDP ⇄ Node.js 3000).
5. `fix.md` — Audit log of resolved bugs (never delete past entries; always log new fixes).
6. `Todo.md` — Global task queue.

## ⚡ Quick Rules:
- **Reality keys**: Stored ONLY in 3x-ui SQLite database (`x-ui.db`). NEVER hardcode in `.env` or Supabase.
- **Inbounds provisioning**: If 3x-ui `addClient` returns 404, the codebase uses `addClientViaFullUpdate`. Keep this fallback intact.
- **Nginx & Ports**: Nginx listens on port **3443**, Xray listens on port **443**. Reality target must be `host.docker.internal:3443`.
- **Node Server Port**: Dynamic `process.env.PORT || (isDocker/Prod ? 3005 : 3000)`. NEVER hardcode `const PORT = 3000` because Nginx proxies to `127.0.0.1:3005` in production (causing 502 Bad Gateway if 3000 is hardcoded).
- **Hysteria 2**: Uses UDP on port 443 (ensure UFW allows 443/udp).
- **Public Repo Only (`SEC-SANITIZE-001`)**: `izi.net` is ALWAYS public (cannot be made private on this GitHub account). NEVER commit real server/CDN IPs, VM IDs, CDN resource IDs, technical CDN CNAMEs, bypass `cdn.*` aliases, live UUIDs, keys, or tokens — keep them in Supabase / `.env` / `/etc/izinet/cascade.env`. Use placeholders in docs and RFC 5737 / `*.example.test` in tests.
- **Code comments**: Tag significant bug fixes with `// FIX-ID: Description`.
- **Ponytail Mode**: Skills installed in `skills/ponytail*`. Use the smallest complete change that solves the issue, no unrequested features/abstractions, standard library first, note skipped items/risks.
- **Validation**: Always run `npm run lint` and `npm run build` before concluding changes.
