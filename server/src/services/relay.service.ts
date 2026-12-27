import { Client } from 'ssh2';
import crypto from 'crypto';
import { deriveX25519PublicKey } from '../utils/x25519';
import { logEvent, shortHash } from '../utils/auditlog';

export interface RelayUpstream {
  host: string;
  port: number;
  uuid: string;
  transport?: 'reality' | 'ws-tls'; // по умолчанию 'reality'
  publicKey?: string; // обязателен для 'reality', не нужен для 'ws-tls'
  shortId?: string;   // обязателен для 'reality', не нужен для 'ws-tls'
  sni: string;
  flow?: string;      // 'xtls-rprx-vision' по умолчанию для 'reality', 'none' если у клиента exit flow не задан
  wsPath?: string;    // для 'ws-tls', по умолчанию '/izinet-ws'
  wsHost?: string;    // для 'ws-tls', по умолчанию sni
  tunnel?: boolean;   // exit доступен через reverse SSH tunnel на 127.0.0.1
}

export interface RelayProvisionInput {
  ip: string;
  sshPort?: number;
  username?: string;
  password?: string;   // используется один раз, не сохраняется
  privateKey?: string; // PEM, альтернатива паролю
  listenPort?: number; // ВНУТРЕННИЙ порт inbound за haproxy (НЕ публичный), по умолчанию 10443
  listenHost?: string; // адрес bind, по умолчанию 127.0.0.1 — снаружи доступ через haproxy на VPS
  sni?: string;        // по умолчанию dl.google.com
  upstream?: RelayUpstream | null; // если задан — трафик уходит на exit (каскад)
  reuseUuid?: string;  // UUID общего клиента: передаётся, чтобы подписки пользователей не ломались
  forceRotate?: boolean; // явная ротация ключей relay (по умолчанию запрещена)
}

export interface RelayProbeDetails {
  curl: boolean;
  configTest: boolean;
  httpCode: string;
  target: string;
  body: string;
  exitIp?: string;
  logTail: string;
  relayVersion: string;
  port: number;
}

export interface RelayProvisionResult {
  ip: string;
  port: number;
  sni: string;
  uuid: string;
  publicKey: string;
  shortId: string;
  cascade: boolean;
  cascadeRequested: boolean;
  cascadeError?: string;
  tunnel?: boolean;
  keysSource: 'existing' | 'generated' | 'explicit-rotate';
  checks: {
    xrayActive: boolean;
    clientInConfig: boolean;
    localPortOpen: boolean;
    configTest: boolean;
    configPath: string;
    xrayVersion: string;
  };
  probeDetails?: RelayProbeDetails;
}

const XRAY_CONFIG = '/usr/local/etc/xray/config.json';
const RELAY_WS_CERT = '/etc/xray/certs/izinet.online.crt';
const RELAY_WS_KEY = '/etc/xray/certs/izinet.online' + '.key';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const WS_PATH_RE = /^\/[A-Za-z0-9._~/-]{0,128}$/;

function shQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function isValidHost(value: unknown): boolean {
  const host = String(value || '').trim();
  if (!host) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return HOST_RE.test(host);
}

export function isValidPort(value: unknown): boolean {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isUuid(value: unknown): boolean {
  return UUID_RE.test(String(value || ''));
}

export function validateUpstream(upstream: RelayUpstream): string[] {
  const errors: string[] = [];
  if (upstream.transport && !['reality', 'ws-tls'].includes(upstream.transport)) {
    errors.push('upstream.transport: ожидается reality или ws-tls');
  }
  if (upstream.tunnel) {
    if (String(upstream.host) !== '127.0.0.1') errors.push('upstream.host: для tunnel ожидается 127.0.0.1');
  } else if (!isValidHost(upstream.host)) {
    errors.push('upstream.host: ожидается IPv4 или домен');
  }
  if (!isValidPort(upstream.port)) errors.push('upstream.port: ожидается 1..65535');
  if (!isUuid(upstream.uuid)) errors.push('upstream.uuid: ожидается UUID');
  if (!isValidHost(upstream.sni)) errors.push('upstream.sni: ожидается домен');

  if (upstream.transport === 'ws-tls') {
    if (upstream.wsPath !== undefined && !WS_PATH_RE.test(String(upstream.wsPath))) {
      errors.push('upstream.wsPath: ожидается путь, начинающийся с /');
    }
    if (upstream.wsHost !== undefined && !isValidHost(upstream.wsHost)) {
      errors.push('upstream.wsHost: ожидается IPv4 или домен');
    }
    return errors;
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(String(upstream.publicKey || ''))) {
    errors.push('upstream.publicKey: ожидается 43-символьный base64url');
  }
  if (!/^[0-9a-f]{0,16}$/i.test(String(upstream.shortId || ''))) {
    errors.push('upstream.shortId: ожидается 0..16 hex-символов');
  }
  if (upstream.flow && !['xtls-rprx-vision', 'none'].includes(upstream.flow)) {
    errors.push('upstream.flow: ожидается xtls-rprx-vision или none');
  }
  return errors;
}

function connect(i: RelayProvisionInput): Promise<Client> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn
      .on('ready', () => resolve(conn))
      .on('error', (e: Error) => reject(new Error(`SSH: ${e.message}`)))
      .connect({
        host: i.ip,
        port: i.sshPort ?? 22,
        username: i.username ?? 'root',
        password: i.password,
        privateKey: i.privateKey,
        readyTimeout: 15000,
      });
  });
}

function exec(conn: Client, cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      let errOut = '';
      stream.on('data', (d: Buffer) => { out += d.toString(); });
      stream.stderr.on('data', (d: Buffer) => { errOut += d.toString(); });
      stream.on('close', (code: number) =>
        code === 0
          ? resolve(`${out}\n${errOut}`.trim())
          : reject(new Error(`команда завершилась с кодом ${code}: ${errOut.trim()}`)),
      );
    });
  });
}

export function buildRelayConfig(p: {
  privateKey: string; uuid: string; shortId: string; port: number; sni: string;
  listenHost?: string;
  upstream?: RelayUpstream | null;
}) {
  const outbounds: any[] = [
    { protocol: 'freedom', tag: 'direct', settings: { domainStrategy: 'UseIPv4' } },
    { protocol: 'blackhole', tag: 'block' },
  ];
  let routing: any = { rules: [] };

  if (p.upstream) {
    if (p.upstream.transport === 'ws-tls') {
      // RELAY-CASCADE-002: VLESS + WS + TLS через Cloudflare CDN без flow и без allowInsecure.
      outbounds.unshift({
        tag: 'cascade-exit',
        protocol: 'vless',
        settings: {
          vnext: [{
            address: p.upstream.host,
            port: p.upstream.port,
            users: [{ id: p.upstream.uuid, encryption: 'none' }],
          }],
        },
        streamSettings: {
          network: 'ws',
          security: 'tls',
          tlsSettings: {
            serverName: p.upstream.sni,
            // FIX-RELAY-CASCADE-003: для Cloudflare WS нужен firefox (Антипаттерн №14).
            fingerprint: 'firefox',
            alpn: ['http/1.1'],
          },
          wsSettings: {
            path: p.upstream.wsPath || '/izinet-ws',
            host: p.upstream.wsHost || p.upstream.sni,
          },
        },
      });
    } else {
      const flow = p.upstream.flow === 'none' ? undefined : (p.upstream.flow ?? 'xtls-rprx-vision');
      outbounds.unshift({
        tag: 'cascade-exit',
        protocol: 'vless',
        settings: {
          vnext: [{
            address: p.upstream.host,
            port: p.upstream.port,
            users: [{ id: p.upstream.uuid, encryption: 'none', ...(flow ? { flow } : {}) }],
          }],
        },
        streamSettings: {
          network: 'tcp',
          security: 'reality',
          realitySettings: {
            serverName: p.upstream.sni,
            fingerprint: 'chrome',
            publicKey: p.upstream.publicKey,
            shortId: p.upstream.shortId,
          },
        },
      });
    }
    // RU-трафик выходит напрямую из Москвы и не попадает в Амстердам.
    // geosite/geoip требуют geoip.dat/geosite.dat на relay (они уже установлены).
    routing = {
      domainStrategy: 'IPIfNonMatch',
      domainMatcher: 'hybrid',
      rules: [
        { type: 'field', domain: ['geosite:category-ads-all'], outboundTag: 'block' },
        { type: 'field', domain: ['geosite:category-ru'], outboundTag: 'direct' },
        { type: 'field', ip: ['geoip:ru', 'geoip:private'], outboundTag: 'direct' },
        { type: 'field', network: 'tcp,udp', outboundTag: 'cascade-exit' },
      ],
    };
  }

  const relayInbound: any = {
    tag: 'relay-in',
    // 127.0.0.1: снаружи relay доступен через NAT 48390 → haproxy → 127.0.0.1:10443
    listen: p.listenHost ?? '127.0.0.1',
    port: p.port,
    protocol: 'vless',
    settings: {
      clients: [{ id: p.uuid, flow: 'xtls-rprx-vision' }],
      decryption: 'none',
    },
    streamSettings: {
      network: 'tcp',
      security: 'reality',
      realitySettings: {
        show: false,
        dest: `${p.sni}:443`,
        xver: 0,
        serverNames: [p.sni],
        privateKey: p.privateKey,
        shortIds: [p.shortId],
      },
    },
    sniffing: { enabled: true, destOverride: ['http', 'tls'] },
  };

  const inbounds: any[] = [relayInbound];
  if (p.upstream) {
    // Дополнительные входы для каскада через тот же публичный 48390:
    // haproxy различает их по SNI (www.microsoft.com / www.samsung.com).
    inbounds.push({
      tag: 'relay-grpc',
      listen: '127.0.0.1',
      port: p.port + 1,
      protocol: 'vless',
      settings: { clients: [{ id: p.uuid }], decryption: 'none' },
      streamSettings: {
        network: 'grpc',
        security: 'reality',
        grpcSettings: { serviceName: 'link' },
        realitySettings: {
          show: false,
          dest: 'www.microsoft.com:443',
          xver: 0,
          serverNames: ['www.microsoft.com'],
          privateKey: p.privateKey,
          shortIds: [p.shortId],
        },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    });
    inbounds.push({
      tag: 'relay-xhttp',
      listen: '127.0.0.1',
      port: p.port + 2,
      protocol: 'vless',
      settings: { clients: [{ id: p.uuid }], decryption: 'none' },
      streamSettings: {
        network: 'xhttp',
        security: 'reality',
        xhttpSettings: { path: '/xhttp', host: 'www.samsung.com', mode: 'auto' },
        realitySettings: {
          show: false,
          dest: 'www.samsung.com:443',
          xver: 0,
          serverNames: ['www.samsung.com'],
          privateKey: p.privateKey,
          shortIds: [p.shortId],
        },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    });
    inbounds.push({
      tag: 'relay-ws',
      listen: '127.0.0.1',
      port: p.port + 3,
      protocol: 'vless',
      settings: { clients: [{ id: p.uuid }], decryption: 'none' },
      streamSettings: {
        network: 'ws',
        security: 'tls',
        wsSettings: { path: '/izinet-ws' },
        tlsSettings: {
          alpn: ['http/1.1'],
          certificates: [{ certificateFile: RELAY_WS_CERT, keyFile: RELAY_WS_KEY }],
        },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    });
    inbounds.push({
      tag: 'relay-socks',
      listen: '127.0.0.1',
      port: 1080,
      protocol: 'socks',
      settings: { auth: 'noauth', udp: true, ip: '127.0.0.1' },
    });
  }

  return {
    log: { loglevel: 'warning' },
    // Российский DNS первым: 1.1.1.1/8.8.8.8 с московского relay могут не отвечать.
    dns: {
      servers: ['77.88.8.8', '77.88.8.1', '8.8.8.8'],
      queryStrategy: 'UseIPv4',
    },
    inbounds,
    outbounds,
    routing,
  };
}

export function parseX25519(raw: string): { privateKey?: string; publicKey?: string; labels: string[] } {
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // Метки для сообщения об ошибке: только текст до двоеточия, без значений ключей
  const labels = lines.map(l => (l.includes(':') ? l.split(':')[0].trim() : '[без метки]'));
  const pick = (re: RegExp): string | undefined => {
    for (const l of lines) {
      const m = re.exec(l);
      if (m) return m[m.length - 1];
    }
    return undefined;
  };
  let privateKey = pick(/private\s*key\s*:\s*(\S+)/i);
  let publicKey = pick(/public\s*key\s*(\([^)]*\))?\s*:\s*(\S+)/i) ?? pick(/password\s*(\([^)]*\))?\s*:\s*(\S+)/i);
  if (!privateKey || !publicKey) {
    // Запасной вариант: ключи x25519 — base64url-строки длиной 43 символа
    const tokens = raw.match(/[A-Za-z0-9_-]{43}/g) || [];
    if (!privateKey) privateKey = tokens[0];
    if (!publicKey) publicKey = tokens[1];
  }
  return { privateKey, publicKey, labels };
}

export function classifyProbeError(logTail: string, httpCode: string): string {
  const log = String(logTail || '').toLowerCase();
  if (log.includes('certificate') || log.includes('x509')) {
    return 'EXIT_TLS_HANDSHAKE: exit не принял Reality (проверьте publicKey/shortId/SNI/flow и версию Xray)';
  }
  if (log.includes('invalid request user id')) {
    return 'EXIT_INVALID_USER: exit не знает UUID клиента relay-cascade';
  }
  if (log.includes('context deadline') || log.includes('timeout')) {
    return 'EXIT_TIMEOUT: relay не получил ответ от exit (порт/файрвол/flow)';
  }
  if (log.includes('connection refused')) {
    return 'EXIT_REFUSED: порт exit закрыт или inbound выключен';
  }
  if (!httpCode || httpCode === '000') {
    return 'PROBE_HTTP_FAILED: временный Xray-клиент не получил ответ (смотрите probeDetails.logTail)';
  }
  return `PROBE_HTTP_${httpCode}: неожиданный ответ probe`;
}

export class RelayService {
  static async provision(input: RelayProvisionInput): Promise<RelayProvisionResult> {
    const port = Number(input.listenPort ?? 10443);
    if (!isValidPort(port)) throw new Error('listenPort: ожидается 1..65535');
    const sni = String(input.sni || 'dl.google.com').trim();
    if (!isValidHost(sni)) throw new Error('sni: ожидается домен');
    if (input.upstream) {
      const errors = validateUpstream(input.upstream);
      if (errors.length) throw new Error(`Некорректные параметры exit: ${errors.join('; ')}`);
    }
    if (input.reuseUuid && !isUuid(input.reuseUuid)) throw new Error('reuseUuid: ожидается UUID');

    const traceId = crypto.randomUUID();
    logEvent('relay.provision.start', {
      trace_id: traceId,
      relay_ip: input.ip,
      listen_port: port,
      cascade_requested: Boolean(input.upstream),
      exit_host: input.upstream?.host,
      exit_port: input.upstream?.port,
    });

    const conn = await connect(input);
    try {
      await exec(conn, 'command -v xray >/dev/null || { echo "xray не установлен" >&2; exit 2; }');

      // Фактический путь конфига: не полагаемся на хардкод, если unit указывает другой -c.
      const unitShow = await exec(conn, 'systemctl show -p ExecStart --value xray 2>/dev/null || true');
      const configMatch = /(?:-config|-c)\s+([^\s;]+)/.exec(unitShow);
      const configPath = configMatch?.[1] || XRAY_CONFIG;
      const configExists = (await exec(conn, `test -f ${shQuote(configPath)} && echo yes || echo no`)).trim() === 'yes';
      logEvent('relay.provision.config', { trace_id: traceId, config_path: configPath, exists: configExists });

      if (input.upstream) {
        const u = input.upstream;
        await exec(conn, `timeout 5 bash -c '</dev/tcp/${u.host}/${u.port}' 2>/dev/null || { echo "exit ${u.host}:${u.port} недоступен с relay" >&2; exit 3; }`);
      }

      let existing: { privateKey?: string; shortId?: string } = {};
      let existingReadError = '';
      if (configExists) {
        const py = [
          'import json,sys',
          'c=json.load(open(sys.argv[1]))',
          'ib=next((i for i in c.get("inbounds",[]) if i.get("port")==int(sys.argv[2])),None)',
          'rs=(ib or {}).get("streamSettings",{}).get("realitySettings",{})',
          'print(json.dumps({"privateKey":rs.get("privateKey"),"shortId":(rs.get("shortIds") or [None])[0]}))',
        ].join(';');
        const existingRaw = await exec(conn, `python3 -c ${shQuote(py)} ${shQuote(configPath)} ${port} 2>/dev/null || true`).catch((e: any) => {
          existingReadError = e.message;
          return '';
        });
        const lastLine = existingRaw.trim().split('\n').pop() || '';
        if (lastLine) {
          try { existing = JSON.parse(lastLine); } catch { existingReadError = 'JSON parse failed'; }
        }
      }

      let privateKey: string;
      let publicKey: string;
      let keysSource: RelayProvisionResult['keysSource'];

      if (input.forceRotate) {
        const keysRaw = await exec(conn, 'xray x25519');
        const parsed = parseX25519(keysRaw);
        if (!parsed.privateKey || !parsed.publicKey) {
          throw new Error(`не удалось разобрать вывод xray x25519 (метки: ${parsed.labels.join(', ') || 'нет'})`);
        }
        privateKey = parsed.privateKey;
        publicKey = parsed.publicKey;
        keysSource = 'explicit-rotate';
      } else if (existing.privateKey) {
        privateKey = existing.privateKey;
        try {
          publicKey = deriveX25519PublicKey(privateKey);
        } catch {
          const derived = parseX25519(await exec(conn, `xray x25519 -i ${shQuote(privateKey)}`));
          if (!derived.publicKey) throw new Error('не удалось вычислить publicKey из текущего ключа relay');
          publicKey = derived.publicKey;
        }
        keysSource = 'existing';
      } else if (configExists) {
        // Конфиг есть, но ключи не прочитаны: молчаливая ротация ломает все подписки.
        throw new Error(
          `RELAY_CONFIG_UNREADABLE: не удалось прочитать privateKey/shortId из ${configPath}` +
          (existingReadError ? ` (${existingReadError})` : '') +
          '. Ключи не изменены. Если ротация действительно нужна — forceRotate=true.',
        );
      } else {
        const keysRaw = await exec(conn, 'xray x25519');
        const parsed = parseX25519(keysRaw);
        if (!parsed.privateKey || !parsed.publicKey) {
          throw new Error(`не удалось разобрать вывод xray x25519 (метки: ${parsed.labels.join(', ') || 'нет'})`);
        }
        privateKey = parsed.privateKey;
        publicKey = parsed.publicKey;
        keysSource = 'generated';
      }

      // UUID переиспользуем: иначе каждая настройка меняла бы его и ломала все подписки.
      const uuid = input.reuseUuid || crypto.randomUUID();
      if (!isUuid(uuid)) throw new Error('UUID relay некорректен');
      const shortId = existing.shortId || crypto.randomBytes(8).toString('hex');
      const cfg = buildRelayConfig({ privateKey, uuid, shortId, port, sni, listenHost: input.listenHost, upstream: input.upstream });
      const b64 = Buffer.from(JSON.stringify(cfg, null, 2)).toString('base64');

      // Резервная копия под известным именем — нужна для отката.
      const bak = `${configPath}.bak.${Date.now()}`;
      const newCfg = `${configPath}.new.json`;
      await exec(conn, `cp -a ${shQuote(configPath)} ${shQuote(bak)} 2>/dev/null || true`);

      let configTest = false;
      try {
        await exec(conn, `echo ${b64} | base64 -d > ${shQuote(newCfg)} && xray run -test -config ${shQuote(newCfg)} >/dev/null 2>&1`);
        configTest = true;
      } catch (e: any) {
        await exec(conn, `rm -f ${shQuote(newCfg)}`).catch(() => {});
        throw new Error(`конфиг relay не прошёл xray run -test: ${e.message}`);
      }

      await exec(conn, `mv ${shQuote(newCfg)} ${shQuote(configPath)} && systemctl restart xray && sleep 2`);

      // Проверки после перезапуска. Любая неудача — откат к бэкапу, а не «тихо сломанный relay».
      const checks: RelayProvisionResult['checks'] = {
        xrayActive: false,
        clientInConfig: false,
        localPortOpen: false,
        configTest,
        configPath,
        xrayVersion: '',
      };
      try {
        checks.xrayActive = (await exec(conn, 'systemctl is-active xray')).trim() === 'active';
        checks.clientInConfig = /^[1-9]/.test((await exec(conn, `grep -c ${uuid} ${shQuote(configPath)} || true`)).trim());
        await exec(conn, `timeout 3 bash -c '</dev/tcp/127.0.0.1/${port}'`);
        checks.localPortOpen = true;
        checks.xrayVersion = (await exec(conn, 'xray version | head -n 1')).trim();
        if (!checks.xrayActive || !checks.clientInConfig || !checks.localPortOpen) {
          throw new Error(`проверки не пройдены: ${JSON.stringify(checks)}`);
        }
      } catch (e: any) {
        await exec(conn, `if [ -f ${shQuote(bak)} ]; then cp -a ${shQuote(bak)} ${shQuote(configPath)} && systemctl restart xray; fi; true`).catch(() => {});
        logEvent('relay.provision.rollback', { trace_id: traceId, reason: e.message }, 'error');
        throw new Error(`relay не прошёл проверку и возвращён к прежнему конфигу: ${e.message}`);
      }

      // Проверка каскада end-to-end: временный Xray-клиент идёт через relay-in → cascade-exit.
      // Если exit не отвечает — relay переводится в прямой режим, чтобы VPN работал.
      let cascadeOk = !input.upstream;
      let cascadeError: string | undefined;
      let probeDetails: RelayProbeDetails | undefined;

      if (input.upstream) {
        const curlOk = (await exec(conn, 'command -v curl >/dev/null 2>&1 && echo yes || echo no')).trim() === 'yes';
        const probePort = 18100 + Math.floor(Math.random() * 300);
        const probe = {
          log: { loglevel: 'debug' },
          inbounds: [{ listen: '127.0.0.1', port: probePort, protocol: 'socks', settings: { udp: false } }],
          outbounds: [{
            protocol: 'vless',
            settings: { vnext: [{ address: '127.0.0.1', port, users: [{ id: uuid, encryption: 'none', flow: 'xtls-rprx-vision' }] }] },
            streamSettings: { network: 'tcp', security: 'reality', realitySettings: { serverName: sni, fingerprint: 'chrome', publicKey, shortId } },
          }],
        };
        const probeB64 = Buffer.from(JSON.stringify(probe)).toString('base64');
        let httpCode = '000';
        let target = '';
        let body = '';
        let logTail = '';
        let probeConfigTest = false;

        if (!curlOk) {
          cascadeError = 'PROBE_CURL_MISSING: на relay нет curl; probe не может проверить каскад. Установите curl или используйте wget-совместимый probe.';
        } else {
          const probeCmd = [
            'P=/root/cascade_probe.json',
            `echo ${probeB64} | base64 -d > $P`,
            'xray run -test -c $P >/tmp/cascade_probe_test.log 2>&1; TEST=$?',
            'if [ $TEST -ne 0 ]; then echo TEST=$TEST; tail -n 30 /tmp/cascade_probe_test.log; rm -f $P; exit 0; fi',
            'echo TEST=0',
            'xray run -c $P >/tmp/cascade_probe.log 2>&1 & PID=$!',
            'sleep 2',
            'for URL in https://api.ipify.org https://www.gstatic.com/generate_204; do',
            `  CODE=$(curl -sS -o /tmp/cascade_probe_body.txt -w '%{http_code}' -m 12 --socks5-hostname 127.0.0.1:${probePort} "$URL" 2>/dev/null || echo 000)`,
            '  if [ "$CODE" = "200" ] || [ "$CODE" = "204" ]; then TARGET="$URL"; HTTP=$CODE; break; fi',
            'done',
            'BODY=$(cat /tmp/cascade_probe_body.txt 2>/dev/null | tr -d "\\n" | head -c 120)',
            'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -f $P',
            'echo CODE=${HTTP:-000}',
            'echo TARGET=${TARGET:-}',
            'echo BODY=${BODY:-}',
          ].join('; ');
          const probeOut = await exec(conn, probeCmd).catch((e: any) => `CODE=000\nPROBE_ERROR=${e.message}`);
          const codeMatch = /CODE=([^\n]*)/.exec(probeOut);
          const targetMatch = /TARGET=([^\n]*)/.exec(probeOut);
          const bodyMatch = /BODY=([^\n]*)/.exec(probeOut);
          httpCode = (codeMatch?.[1] || '000').trim();
          target = (targetMatch?.[1] || '').trim();
          body = (bodyMatch?.[1] || '').trim();
          probeConfigTest = /TEST=0/.test(probeOut);
          logTail = probeConfigTest
            ? await exec(conn, 'tail -n 60 /tmp/cascade_probe.log 2>/dev/null || true').catch(() => '')
            : probeOut;
          logEvent('relay.probe', { trace_id: traceId, http_code: httpCode, target, body, config_test: probeConfigTest }, httpCode === '200' || httpCode === '204' ? 'info' : 'warn');
        }

        probeDetails = {
          curl: curlOk,
          configTest: probeConfigTest,
          httpCode,
          target,
          body,
          exitIp: /^\d{1,3}(\.\d{1,3}){3}$/.test(body) ? body : undefined,
          logTail: logTail.slice(0, 4000),
          relayVersion: checks.xrayVersion,
          port: probePort,
        };

        cascadeOk = httpCode === '200' || httpCode === '204';
        if (!cascadeOk) {
          cascadeError = cascadeError || (!probeConfigTest
            ? 'PROBE_CONFIG_INVALID: временный Xray-клиент не запустился; смотрите probeDetails.logTail'
            : classifyProbeError(logTail, httpCode));
          const directCfg = buildRelayConfig({ privateKey, uuid, shortId, port, sni, listenHost: input.listenHost, upstream: null });
          const dB64 = Buffer.from(JSON.stringify(directCfg, null, 2)).toString('base64');
          await exec(conn,
            `echo ${dB64} | base64 -d > ${configPath}.direct.json && xray run -test -config ${configPath}.direct.json >/dev/null && ` +
            `mv ${configPath}.direct.json ${configPath} && systemctl restart xray && sleep 2 && systemctl is-active xray`
          );
          logEvent('relay.provision.fallback_direct', { trace_id: traceId, error: cascadeError }, 'warn');
        }
      }

      const result: RelayProvisionResult = {
        ip: input.ip, port, sni, uuid, publicKey, shortId,
        cascade: cascadeOk && !!input.upstream,
        cascadeRequested: !!input.upstream,
        tunnel: Boolean(input.upstream?.tunnel),
        cascadeError,
        keysSource,
        checks,
        probeDetails,
      };
      logEvent('relay.provision.done', {
        trace_id: traceId,
        cascade: result.cascade,
        keys_source: keysSource,
        uuid_hash: shortHash(uuid),
        public_key_fp: shortHash(publicKey),
        error: cascadeError,
      });
      return result;
    } finally {
      conn.end();
    }
  }
}
