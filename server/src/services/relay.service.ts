import { Client } from 'ssh2';
import crypto from 'crypto';

export interface RelayUpstream {
  host: string;
  port: number;
  uuid: string;
  publicKey: string;
  shortId: string;
  sni: string;
}

export interface RelayProvisionInput {
  ip: string;
  sshPort?: number;
  username?: string;
  password?: string;   // используется один раз, не сохраняется
  privateKey?: string; // PEM, альтернатива паролю
  listenPort?: number; // локальный порт inbound за haproxy, по умолчанию 10443
  sni?: string;        // по умолчанию dl.google.com
  upstream?: RelayUpstream | null; // если задан — трафик уходит на exit (каскад)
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
  upstream?: RelayUpstream | null;
}) {
  const outbounds: any[] = [
    { protocol: 'freedom', tag: 'direct' },
    { protocol: 'blackhole', tag: 'block' },
  ];
  let routing: any = { rules: [] };

  if (p.upstream) {
    outbounds.unshift({
      tag: 'cascade-exit',
      protocol: 'vless',
      settings: {
        vnext: [{
          address: p.upstream.host,
          port: p.upstream.port,
          users: [{ id: p.upstream.uuid, encryption: 'none', flow: 'xtls-rprx-vision' }],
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
      listen: '127.0.0.1',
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

      // Разные версии xray печатают "PrivateKey"/"Password" или "Public key" — разбираем гибко
      const keysRaw = await exec(conn, 'xray x25519');
      const { privateKey, publicKey, labels } = parseX25519(keysRaw);
      if (!privateKey || !publicKey) {
        throw new Error(`не удалось разобрать вывод xray x25519 (метки: ${labels.join(', ') || 'нет'})`);
      }

      const uuid = crypto.randomUUID();
      const shortId = crypto.randomBytes(8).toString('hex');
      const cfg = buildRelayConfig({ privateKey, uuid, shortId, port, sni, upstream: input.upstream });
      const b64 = Buffer.from(JSON.stringify(cfg, null, 2)).toString('base64');

      await exec(conn, [
        `cp -a ${XRAY_CONFIG} ${XRAY_CONFIG}.bak.$(date +%s) 2>/dev/null || true`,
        `echo ${b64} | base64 -d > /usr/local/etc/xray/config.new.json`,
        `xray run -test -config /usr/local/etc/xray/config.new.json >/dev/null`,
        `mv /usr/local/etc/xray/config.new.json ${XRAY_CONFIG}`,
        'systemctl restart xray',
        'sleep 2',
        'systemctl is-active xray',
      ].join(' && '));
      // Проверка: клиент действительно в файле конфига (иначе подключения будут отвергаться)
      const check = await exec(conn, `grep -c ${uuid} ${XRAY_CONFIG}`);
      if (!/^[1-9]/.test(check.trim())) throw new Error('клиент не записан в конфиг relay');

      return { ip: input.ip, port, sni, uuid, publicKey, shortId, cascade: !!input.upstream };
    } finally {
      conn.end();
    }
  }
}