import { Client } from 'ssh2';
import crypto from 'crypto';

export interface RelayUpstream {
  host: string;
  port: number;
  uuid: string;
  publicKey: string;
  shortId: string;
  sni: string;
  flow?: string; // 'xtls-rprx-vision' по умолчанию, 'none' если у клиента exit flow не задан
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
}

export interface RelayProvisionResult {
  ip: string;
  port: number;
  sni: string;
  uuid: string;
  publicKey: string;
  shortId: string;
  cascade: boolean;
}

const XRAY_CONFIG = '/usr/local/etc/xray/config.json';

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
    { protocol: 'freedom', tag: 'direct' },
    { protocol: 'blackhole', tag: 'block' },
  ];
  let routing: any = { rules: [] };

  if (p.upstream) {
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
    routing = { rules: [{ type: 'field', network: 'tcp,udp', outboundTag: 'cascade-exit' }] };
  }

  return {
    log: { loglevel: 'warning' },
    inbounds: [{
      tag: 'relay-in',
      // 127.0.0.1: снаружи relay доступен через NAT 48390 → sshd/haproxy → 127.0.0.1:10443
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
    }],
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

export class RelayService {
  static async provision(input: RelayProvisionInput): Promise<RelayProvisionResult> {
    const port = input.listenPort ?? 10443;
    const sni = input.sni ?? 'dl.google.com';
    const conn = await connect(input);
    try {
      await exec(conn, 'command -v xray >/dev/null || { echo "xray не установлен" >&2; exit 2; }');

      // Preflight: недоступный exit ловится до того, как трогаем рабочий конфиг.
      if (input.upstream) {
        const u = input.upstream;
        await exec(conn, `timeout 5 bash -c '</dev/tcp/${u.host}/${u.port}' 2>/dev/null || { echo "exit ${u.host}:${u.port} недоступен с relay" >&2; exit 3; }`);
      }

      // Ключи и shortId берём из уже работающего конфига relay, если он есть.
      // Тогда повторная настройка не меняет ссылку подписки (pbk/sid остаются прежними).
      const existingRaw = await exec(conn,
        `python3 -c "import json;c=json.load(open('${XRAY_CONFIG}'));ib=[i for i in c['inbounds'] if i.get('port')==${port}][0];rs=ib['streamSettings']['realitySettings'];print(json.dumps({'privateKey':rs.get('privateKey'),'shortId':(rs.get('shortIds') or [None])[0]}))" 2>/dev/null || echo '{}'`
      ).catch(() => '{}');
      let existing: { privateKey?: string; shortId?: string } = {};
      try { existing = JSON.parse(existingRaw.trim().split('\n').pop() || '{}'); } catch { existing = {}; }

      let privateKey: string;
      let publicKey: string;
      if (existing.privateKey && existing.shortId) {
        privateKey = existing.privateKey;
        const derived = parseX25519(await exec(conn, `xray x25519 -i ${privateKey}`));
        if (!derived.publicKey) throw new Error('не удалось вычислить publicKey из текущего ключа relay');
        publicKey = derived.publicKey;
      } else {
        const keysRaw = await exec(conn, 'xray x25519');
        const parsed = parseX25519(keysRaw);
        if (!parsed.privateKey || !parsed.publicKey) {
          throw new Error(`не удалось разобрать вывод xray x25519 (метки: ${parsed.labels.join(', ') || 'нет'})`);
        }
        privateKey = parsed.privateKey;
        publicKey = parsed.publicKey;
      }

      // UUID переиспользуем: иначе каждая настройка меняла бы его и ломала все подписки.
      const uuid = input.reuseUuid || crypto.randomUUID();
      const shortId = existing.shortId || crypto.randomBytes(8).toString('hex');
      const cfg = buildRelayConfig({ privateKey, uuid, shortId, port, sni, listenHost: input.listenHost, upstream: input.upstream });
      const b64 = Buffer.from(JSON.stringify(cfg, null, 2)).toString('base64');

      // Резервная копия под известным именем — нужна для отката.
      const bak = `${XRAY_CONFIG}.bak.${Date.now()}`;
      const newCfg = `${XRAY_CONFIG}.new.json`;
      await exec(conn, `cp -a ${XRAY_CONFIG} ${bak} 2>/dev/null || true`);
      await exec(conn, `echo ${b64} | base64 -d > ${newCfg} && xray run -test -config ${newCfg} >/dev/null`);
      await exec(conn, `mv ${newCfg} ${XRAY_CONFIG} && systemctl restart xray && sleep 2`);

      // Проверки после перезапуска. Любая неудача — откат к бэкапу, а не «тихо сломанный relay».
      const checks = {
        xrayActive: false,
        clientInConfig: false,
        localPortOpen: false,
      };
      try {
        checks.xrayActive = (await exec(conn, 'systemctl is-active xray')).trim() === 'active';
        checks.clientInConfig = /^[1-9]/.test((await exec(conn, `grep -c ${uuid} ${XRAY_CONFIG} || true`)).trim());
        await exec(conn, `timeout 3 bash -c '</dev/tcp/127.0.0.1/${port}'`);
        checks.localPortOpen = true;
        if (!checks.xrayActive || !checks.clientInConfig || !checks.localPortOpen) {
          throw new Error(`проверки не пройдены: ${JSON.stringify(checks)}`);
        }
      } catch (e: any) {
        await exec(conn, `if [ -f ${bak} ]; then cp -a ${bak} ${XRAY_CONFIG} && systemctl restart xray; fi; true`).catch(() => {});
        throw new Error(`relay не прошёл проверку и возвращён к прежнему конфигу: ${e.message}`);
      }

      // Проверка каскада end-to-end: временный xray-клиент идёт через relay-in → cascade-exit и
      // запрашивает внешний URL. Если exit не отвечает — relay переводится в прямой режим,
      // чтобы VPN работал (через relay), а не висел в «NO AVAILABLE PROXIES».
      let cascadeOk = !input.upstream;
      let cascadeError: string | undefined;
      if (input.upstream) {
        const probe = {
          log: { loglevel: 'warning' },
          inbounds: [{ listen: '127.0.0.1', port: 18081, protocol: 'socks', settings: { udp: false } }],
          outbounds: [{
            protocol: 'vless',
            settings: { vnext: [{ address: '127.0.0.1', port, users: [{ id: uuid, encryption: 'none', flow: 'xtls-rprx-vision' }] }] },
            streamSettings: { network: 'tcp', security: 'reality', realitySettings: { serverName: sni, fingerprint: 'chrome', publicKey, shortId } },
          }],
        };
        const probeB64 = Buffer.from(JSON.stringify(probe)).toString('base64');
        const probeOut = await exec(conn,
          `P=/root/cascade_probe.json; echo ${probeB64} | base64 -d > $P; xray run -c $P >/tmp/cascade_probe.log 2>&1 & PID=$!; sleep 2; ` +
          `CODE=$(curl -s -o /dev/null -w '%{http_code}' -m 12 --socks5-hostname 127.0.0.1:18081 https://www.gstatic.com/generate_204); ` +
          `kill $PID 2>/dev/null; rm -f $P; echo CODE=$CODE`
        ).catch((e: any) => `CODE=error ${e.message}`);
        cascadeOk = /CODE=204/.test(probeOut);
        if (!cascadeOk) {
          cascadeError = 'exit не отвечает на проверку каскада; relay переведён в прямой режим (VPN работает через relay). Проверьте inbound exit: enable, flow клиента, shortId, publicKey.';
          const directCfg = buildRelayConfig({ privateKey, uuid, shortId, port, sni, listenHost: input.listenHost, upstream: null });
          const dB64 = Buffer.from(JSON.stringify(directCfg, null, 2)).toString('base64');
          await exec(conn,
            `echo ${dB64} | base64 -d > ${XRAY_CONFIG}.direct.json && xray run -test -config ${XRAY_CONFIG}.direct.json >/dev/null && ` +
            `mv ${XRAY_CONFIG}.direct.json ${XRAY_CONFIG} && systemctl restart xray && sleep 2 && systemctl is-active xray`
          );
        }
      }

      return { ip: input.ip, port, sni, uuid, publicKey, shortId, cascade: cascadeOk && !!input.upstream, cascadeRequested: !!input.upstream, cascadeError, checks } as any;
    } finally {
      conn.end();
    }
  }
}
