import { deriveX25519PublicKey } from './x25519';

export type ExitInboundInfo = {
  ok: true;
  server: { id: string; name: string; host: string };
  inbound: { id: number; port: number; remark: string; protocol: string; enable: boolean };
  host: string;
  port: number;
  uuid: string;
  publicKey: string;
  publicKeySource: 'config' | 'nested' | 'derived-from-private' | 'missing';
  shortId: string;
  sni: string;
  flow: string;
  headerType: string;
  tunnelHost: string;
  tunnelPort: number;
  serverNames: string[];
  shortIds: string[];
  clients: Array<{ id: string; email: string; flow: string; enable: boolean }>;
  warnings: string[];
};

export function parseMaybeObject(value: unknown): any {
  if (value == null) return {};
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return {};
}

function isEnabled(client: any): boolean {
  return client?.enable !== false && client?.enable !== 0;
}

/**
 * Преобразует inbound из 3x-ui в канонические параметры для формы relay.
 * Если publicKey не хранится в конфиге (частая проблема 3x-ui), он выводится
 * из privateKey через X25519 — без раскрытия privateKey наружу.
 */
export function mapExitInbound(server: any, inbound: any): ExitInboundInfo {
  const stream = parseMaybeObject(inbound.streamSettings);
  const settings = parseMaybeObject(inbound.settings);
  const rs = stream.realitySettings || {};
  const inner = rs.settings || {};
  const headerType = String(stream.tcpSettings?.header?.type || 'none').toLowerCase();
  const clients = Array.isArray(settings.clients) ? settings.clients : [];

  const relayClient =
    clients.find((client: any) => isEnabled(client) && /relay|cascade/i.test(String(client.email || ''))) ||
    clients.find((client: any) => isEnabled(client) && client.flow === 'xtls-rprx-vision') ||
    clients.find((client: any) => isEnabled(client)) ||
    clients[0];

  let publicKey = String(rs.publicKey || '').trim();
  let publicKeySource: ExitInboundInfo['publicKeySource'] = publicKey ? 'config' : 'missing';
  if (!publicKey && inner.publicKey) {
    publicKey = String(inner.publicKey).trim();
    publicKeySource = 'nested';
  }
  if (!publicKey && rs.privateKey) {
    try {
      publicKey = deriveX25519PublicKey(String(rs.privateKey));
      publicKeySource = 'derived-from-private';
    } catch {
      publicKeySource = 'missing';
    }
  }

  const host = String(server.public_host || server.domain || server.ip || '')
    .replace(/^https?:\/\//, '')
    .split(':')[0];
  const warnings: string[] = [];
  if (!publicKey) warnings.push('publicKey отсутствует в конфиге и не выводится из privateKey — заполните вручную');
  if (publicKeySource === 'derived-from-private') warnings.push('publicKey выведен из privateKey (в конфиге его не было)');
  if (!relayClient) warnings.push('не найден клиент relay-cascade — выберите inbound с нужным клиентом');
  if (!rs.serverNames?.length) warnings.push('serverNames пуст — Reality не сможет принять клиента');
  if (!rs.shortIds?.length) warnings.push('shortIds пуст — Reality не сможет принять клиента');
  if (headerType === 'http') {
    warnings.push('tcpSettings.header.type=http несовместим с Reality+Vision; нужен header.type=none (см. scripts/fix_exit_2443_header.py)');
  }

  return {
    ok: true,
    server: { id: String(server.id), name: String(server.name || ''), host },
    inbound: {
      id: Number(inbound.id),
      port: Number(inbound.port),
      remark: String(inbound.remark || ''),
      protocol: String(inbound.protocol || ''),
      enable: inbound.enable !== false && inbound.enable !== 0,
    },
    host,
    port: Number(inbound.port),
    uuid: String(relayClient?.id || ''),
    publicKey,
    publicKeySource,
    shortId: String((rs.shortIds || [])[0] || ''),
    sni: String((rs.serverNames || [])[0] || inner.serverName || ''),
    flow: String(relayClient?.flow || ''),
    headerType,
    tunnelHost: '127.0.0.1',
    tunnelPort: 2443,
    serverNames: Array.isArray(rs.serverNames) ? rs.serverNames : [],
    shortIds: Array.isArray(rs.shortIds) ? rs.shortIds : [],
    clients: clients.map((client: any) => ({
      id: String(client.id || ''),
      email: String(client.email || ''),
      flow: String(client.flow || ''),
      enable: isEnabled(client),
    })),
    warnings,
  };
}
