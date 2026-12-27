import { execSync } from 'child_process';
import https from 'https';
import net from 'net';

export type DiagStatus = 'ok' | 'warn' | 'fail';

export interface SshBannerProbeResult {
  tcpConnected: boolean;
  bannerReceived: boolean;
  banner: string;
  error?: string;
  ms: number;
}

export interface WsUpgradeProbeResult {
  upgraded: boolean;
  statusCode: number;
  contentType: string;
  error?: string;
  ms: number;
}

export interface HostCascadeSnapshot {
  wsService: string;
  wsPort8080: boolean;
  wsPath: string;
  wsUuidPrefix: string;
  wsClientsCount: number;
  nginxService: string;
  nginxWsLocation: boolean;
  tunnelService: string;
  syncTimer: string;
  syncLast: string;
}

/**
 * Проверяет TCP-доступность и получение SSH-баннера от relay.
 * Позволяет отличить полную недоступность порта от дропа TCP-payload (Антипаттерн №13).
 */
export function probeSshBanner(host: string, port: number, timeoutMs = 4000): Promise<SshBannerProbeResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let tcpConnected = false;
    let buffer = '';

    const socket = net.createConnection({ host, port });

    const finish = (res: Omit<SshBannerProbeResult, 'ms'>) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ...res, ms: Date.now() - started });
    };

    const timer = setTimeout(() => {
      finish({
        tcpConnected,
        bannerReceived: false,
        banner: '',
        error: tcpConnected ? 'таймаут ожидания SSH-баннера' : 'таймаут TCP-подключения',
      });
    }, timeoutMs);

    const done = (res: Omit<SshBannerProbeResult, 'ms'>) => {
      clearTimeout(timer);
      finish(res);
    };

    socket.on('connect', () => {
      tcpConnected = true;
      try {
        socket.write('SSH-2.0-izinet-diag\r\n');
      } catch (err: any) {
        done({ tcpConnected: true, bannerReceived: false, banner: '', error: err?.message || 'ошибка записи' });
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nlIdx = buffer.indexOf('\n');
      const clean = (nlIdx >= 0 ? buffer.slice(0, nlIdx) : buffer)
        .replace(/[^\x20-\x7E]/g, '')
        .trim()
        .slice(0, 120);
      if (nlIdx >= 0 || buffer.length >= 120 || clean.startsWith('SSH-')) {
        done({
          tcpConnected: true,
          bannerReceived: clean.length > 0,
          banner: clean,
        });
      }
    });

    socket.on('end', () => {
      const clean = buffer.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 120);
      done({
        tcpConnected,
        bannerReceived: clean.length > 0,
        banner: clean,
        error: clean.length > 0 ? undefined : 'соединение закрыто без SSH-баннера',
      });
    });

    socket.on('error', (err: any) => {
      done({
        tcpConnected,
        bannerReceived: false,
        banner: '',
        error: err?.code || err?.message || 'ошибка сокета',
      });
    });
  });
}

export function classifySshBannerResult(
  res: SshBannerProbeResult,
  host: string,
  port: number,
  tunnelConfigured: boolean
): { status: DiagStatus; detail: string } {
  const target = `${host}:${port}`;
  if (res.bannerReceived && res.banner.startsWith('SSH-')) {
    return { status: 'ok', detail: `${target} — баннер получен: ${res.banner}` };
  }
  if (res.tcpConnected && !res.bannerReceived) {
    return {
      status: tunnelConfigured ? 'fail' : 'warn',
      detail: `${target} — TCP открыт, но SSH-баннер не пришёл — вероятна блокировка payload ТСПУ (Антипаттерн №13); используйте Cloudflare WS вместо SSH-туннеля${res.error ? ` (${res.error})` : ''}`,
    };
  }
  if (res.bannerReceived) {
    return {
      status: 'warn',
      detail: `${target} — TCP открыт, получен неожиданный ответ вместо SSH-баннера: ${res.banner}`,
    };
  }
  return {
    status: 'fail',
    detail: `${target} — TCP недоступен${res.error ? `: ${res.error}` : ''}`,
  };
}

export interface WsUpgradeProbeOptions {
  connectHost?: string;
  ca?: string | Buffer;
}

/**
 * Выполняет HTTPS WebSocket Upgrade запрос к публичному шлюзу CDN WS (/izinet-ws).
 */
export function probeWsUpgrade(
  urlStr: string,
  timeoutMs = 6000,
  options?: WsUpgradeProbeOptions
): Promise<WsUpgradeProbeResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (err: any) {
      resolve({
        upgraded: false,
        statusCode: 0,
        contentType: '',
        error: err?.message || 'некорректный URL',
        ms: Date.now() - started,
      });
      return;
    }

    const connectHost = options?.connectHost?.trim() || parsed.hostname;
    const req = https.request(
      {
        hostname: connectHost,
        servername: parsed.hostname,
        ...(options?.ca ? { ca: options.ca } : {}),
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Host: parsed.host,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '');
        res.resume();
        if (settled) return;
        settled = true;
        resolve({ upgraded: false, statusCode, contentType, ms: Date.now() - started });
      }
    );

    req.setTimeout(timeoutMs, () => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`таймаут ${Math.round(timeoutMs / 1000)} с`));
    });

    req.on('upgrade', (res, socket) => {
      socket.destroy();
      if (settled) return;
      settled = true;
      resolve({
        upgraded: true,
        statusCode: res.statusCode || 101,
        contentType: String(res.headers['content-type'] || ''),
        ms: Date.now() - started,
      });
    });

    req.on('error', (err: any) => {
      if (settled) return;
      settled = true;
      resolve({
        upgraded: false,
        statusCode: 0,
        contentType: '',
        error: err?.message || 'ошибка запроса',
        ms: Date.now() - started,
      });
    });

    req.end();
  });
}

export function classifyWsUpgradeResult(res: WsUpgradeProbeResult, providerLabel = 'CDN'): { status: DiagStatus; detail: string } {
  if (res.upgraded || res.statusCode === 101) {
    return {
      status: 'ok',
      detail: `HTTP 101 Switching Protocols — ${providerLabel}, Nginx и izinet-ws принимают WebSocket`,
    };
  }
  if (res.error || res.statusCode === 0) {
    return {
      status: 'fail',
      detail: `нет ответа от WS-шлюза: ${res.error || 'неизвестная ошибка'}`,
    };
  }
  if (res.statusCode === 400) {
    return {
      status: 'warn',
      detail: `HTTP 400 — Xray WS ответил, но WebSocket upgrade отклонён (проверьте WebSockets в ${providerLabel} и Upgrade-заголовки Nginx)`,
    };
  }
  if (res.statusCode === 403) {
    return {
      status: 'fail',
      detail: `HTTP 403 — запрос заблокирован ${providerLabel} WAF/правилами безопасности`,
    };
  }
  if (res.statusCode === 404 || res.statusCode === 200) {
    const ct = res.contentType ? ` (${res.contentType})` : '';
    return {
      status: 'fail',
      detail: `HTTP ${res.statusCode}${ct} — Nginx не проксирует /izinet-ws на 127.0.0.1:8080 (запрос попал в SPA или 404)`,
    };
  }
  if (res.statusCode >= 500) {
    return {
      status: 'fail',
      detail: `HTTP ${res.statusCode} — Nginx проксирует /izinet-ws, но бэкенд izinet-ws на :8080 не отвечает`,
    };
  }
  return {
    status: 'warn',
    detail: `неожиданный статус HTTP ${res.statusCode}${res.contentType ? ` (${res.contentType})` : ''}`,
  };
}

function parseMaybeObj(value: any): any {
  if (value == null) return {};
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return {};
}

export function checkExitCascadeInbound(inbounds: any[], targetPort = 2443): { status: DiagStatus; detail: string } {
  const inbound = (inbounds || []).find((i: any) => Number(i?.port) === targetPort);
  if (!inbound) {
    return { status: 'warn', detail: `инбаунд :${targetPort} не найден в 3x-ui` };
  }
  const ss = parseMaybeObj(inbound.streamSettings);
  const st = parseMaybeObj(inbound.settings);
  const headerType = String(ss?.tcpSettings?.header?.type || 'none');
  const security = String(ss?.security || 'none');
  const enabled = Boolean(inbound.enable);
  const clients: any[] = Array.isArray(st?.clients) ? st.clients : [];
  const relayClient = clients.find((c: any) => c?.email === 'relay-cascade');
  const activeClients = clients.filter((c: any) => c?.enable !== false);

  if (headerType === 'http') {
    return {
      status: 'fail',
      detail: `инбаунд :${targetPort} имеет tcpSettings.header.type=http (несовместимо с Reality+Vision; запустите scripts/fix_exit_2443_header.py)`,
    };
  }
  if (!enabled) {
    return { status: 'fail', detail: `инбаунд :${targetPort} выключен (security=${security}, header=${headerType})` };
  }
  if (security !== 'reality') {
    return { status: 'warn', detail: `инбаунд :${targetPort} использует security=${security} вместо reality (header=${headerType})` };
  }
  if (activeClients.length === 0) {
    return { status: 'fail', detail: `инбаунд :${targetPort} включён, но активных клиентов нет` };
  }
  const clientInfo = relayClient
    ? `relay-cascade (${relayClient.enable === false ? 'выключен' : 'активен'})`
    : `relay-cascade не найден (активных клиентов: ${activeClients.length})`;
  const status: DiagStatus = relayClient && relayClient.enable === false ? 'warn' : 'ok';
  return {
    status,
    detail: `включён, security=reality, header=${headerType}, ${clientInfo}`,
  };
}

export interface ServerInboundsEntry {
  server: {
    id?: string;
    name?: string;
    ip?: string;
    domain?: string;
    public_host?: string;
    api_url?: string;
  };
  inbounds: any[];
  loadError?: string;
}

export interface RelayExitRef {
  exitHost?: string;
  exitPort?: number;
  tunnel?: boolean;
}

function normalizeHost(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  const withoutProto = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const hostPort = withoutProto.split('/')[0] || '';
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    return end >= 0 ? hostPort.slice(1, end) : hostPort;
  }
  return hostPort.split(':')[0] || '';
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function serverMatchesHost(server: ServerInboundsEntry['server'], targetHost: string): boolean {
  if (!targetHost) return false;
  return [server.ip, server.domain, server.public_host].some(
    (candidate) => normalizeHost(candidate) === targetHost
  );
}

export function selectExitServerEntry(
  entries: ServerInboundsEntry[],
  relay: RelayExitRef | null,
  localHostHint?: string
): { entry: ServerInboundsEntry | null; reason?: string } {
  if (!entries || entries.length === 0) {
    return { entry: null, reason: 'нет активных VPN-серверов' };
  }

  const exitHost = normalizeHost(relay?.exitHost);
  if (exitHost && !isLoopbackHost(exitHost)) {
    const matched = entries.find((e) => serverMatchesHost(e.server, exitHost));
    if (matched) return { entry: matched };
    return {
      entry: null,
      reason: `настроенный exit-сервер (${relay?.exitHost}) не найден среди активных серверов`,
    };
  }

  if (entries.length === 1) {
    return { entry: entries[0] };
  }

  const hint = normalizeHost(localHostHint);
  if (hint) {
    const matched = entries.find((e) => serverMatchesHost(e.server, hint));
    if (matched) return { entry: matched };
  }

  // В таблице vpn_servers адрес панели хранится в server.ip || server.domain (см. xui.service.ts:922).
  const localCandidates = entries.filter((e) =>
    [e.server.ip, e.server.domain, e.server.api_url].some((val) => {
      const s = String(val || '').toLowerCase();
      return s.includes('x3-ui') || s.includes('127.0.0.1') || s.includes('localhost');
    })
  );
  if (localCandidates.length === 1) {
    return { entry: localCandidates[0] };
  }

  return {
    entry: null,
    reason: 'несколько активных серверов — невозможно однозначно определить exit-сервер (укажите exitHost в RELAY_CASCADE или PUBLIC_HOST)',
  };
}

export function checkExitCascadeInboundForExit(
  entries: ServerInboundsEntry[],
  relay: RelayExitRef | null,
  localHostHint?: string
): { status: DiagStatus; detail: string } {
  const { entry, reason } = selectExitServerEntry(entries, relay, localHostHint);
  if (!entry) {
    return { status: 'warn', detail: reason || 'exit-сервер не определён' };
  }
  const name = entry.server.name || entry.server.ip || entry.server.id || 'exit';
  if (entry.loadError) {
    return { status: 'fail', detail: `exit «${name}»: не удалось прочитать инбаунды (${entry.loadError})` };
  }
  const targetPort = relay?.exitPort && relay.exitPort !== 443 ? relay.exitPort : 2443;
  const res = checkExitCascadeInbound(entry.inbounds, targetPort);
  return { status: res.status, detail: `exit «${name}»: ${res.detail}` };
}

export function parseHostCascadeSnapshot(raw: string): HostCascadeSnapshot {
  const map: Record<string, string> = {};
  for (const line of String(raw || '').split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    map[key] = val;
  }
  const wsCfgParts = (map.ws_config || '').split('|');
  const wsPath = wsCfgParts[0] || '';
  const wsUuidPrefix = (wsCfgParts[1] || '').slice(0, 8);
  const wsClientsCount = Number(wsCfgParts[2] || '0') || 0;
  return {
    wsService: map.ws_service || 'unknown',
    wsPort8080: map.ws_port8080 === 'yes',
    wsPath,
    wsUuidPrefix,
    wsClientsCount,
    nginxService: map.nginx_service || 'unknown',
    nginxWsLocation: map.nginx_ws_location === 'yes',
    tunnelService: map.tunnel_service || 'unknown',
    syncTimer: map.sync_timer || 'unknown',
    syncLast: (map.sync_last || '').slice(0, 140),
  };
}

/**
 * Снимает несекретный срез состояния хост-служб каскада через nsenter.
 * В dev-среде (не Docker/production) или при недоступности docker CLI возвращает null.
 */
export function readHostCascadeSnapshot(): HostCascadeSnapshot | null {
  const isProdDocker = process.env.IS_DOCKER === 'true' || process.env.NODE_ENV === 'production';
  if (!isProdDocker) return null;

  const hostScript = [
    'echo "ws_service=$(systemctl is-active izinet-ws.service 2>/dev/null || echo inactive)"',
    'if ss -ltn 2>/dev/null | grep -qE "[:.]8080[[:space:]]"; then echo "ws_port8080=yes"; else echo "ws_port8080=no"; fi',
    'echo "ws_config=$(python3 -c \'import json; d=json.load(open(\"/opt/izinet/ws-inbound/config.json\")); ib=(d.get(\"inbounds\") or [{}])[0]; cs=(ib.get(\"settings\") or {}).get(\"clients\") or []; p=((ib.get(\"streamSettings\") or {}).get(\"wsSettings\") or {}).get(\"path\",\"\"); u=str((cs[0] if cs else {}).get(\"id\",\"\"))[:8]; print(f\"{p}|{u}|{len(cs)}\")\' 2>/dev/null || echo "")"',
    'echo "nginx_service=$(systemctl is-active nginx 2>/dev/null || echo inactive)"',
    'if grep -rq "location /izinet-ws" /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/sites-available/izinet 2>/dev/null; then echo "nginx_ws_location=yes"; else echo "nginx_ws_location=no"; fi',
    'echo "tunnel_service=$(systemctl is-active izinet-relay-tunnel.service 2>/dev/null || echo inactive)"',
    'echo "sync_timer=$(systemctl is-active izinet-relay-sync.timer 2>/dev/null || echo inactive)"',
    'echo "sync_last=$(tail -n 1 /var/log/izinet/sync_relay.log 2>/dev/null | cut -c1-140 || echo "")"',
  ].join('; ');

  try {
    const escaped = hostScript.replace(/'/g, "'\\''");
    const cmd = `docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i sh -c '${escaped}'`;
    const out = execSync(cmd, { timeout: 12000 }).toString('utf8');
    return parseHostCascadeSnapshot(out);
  } catch {
    return null;
  }
}
