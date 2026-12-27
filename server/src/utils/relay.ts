import { supabase } from '../services/supabase';

export interface RelaySettings {
  ip: string;
  port: number;
  sni: string;
  publicKey: string;
  shortId: string;
  uuid: string;
  /** Результат последней проверки каскада. undefined — старые настройки, считаем рабочими. */
  cascade?: boolean;
  cascadeError?: string;
  lastProbeAt?: string;
  exitHost?: string;
  exitPort?: number;
  tunnel?: boolean;
  cdnWsUrl?: string;
  cdnConnectHost?: string;
}

const KEY = process.env.RELAY_SETTINGS_KEY || 'RELAY_CASCADE';

export async function getRelaySettings(): Promise<RelaySettings | null> {
  try {
    const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
    if (!data?.value) return null;
    const v = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
    if (!v?.ip || !v?.uuid || !v?.publicKey || !v?.shortId) return null;
    return {
      ip: v.ip,
      port: Number(v.port) || 48390,
      sni: v.sni || 'dl.google.com',
      publicKey: v.publicKey,
      shortId: v.shortId,
      uuid: v.uuid,
      cascade: v.cascade !== false,
      cascadeError: v.cascadeError,
      lastProbeAt: v.lastProbeAt,
      exitHost: v.exitHost,
      exitPort: Number(v.exitPort) || undefined,
      tunnel: Boolean(v.tunnel),
      cdnWsUrl: v.cdnWsUrl ? String(v.cdnWsUrl).trim() : undefined,
      cdnConnectHost: v.cdnConnectHost ? String(v.cdnConnectHost).trim() : undefined,
    };
  } catch {
    return null;
  }
}

export async function saveRelaySettings(s: RelaySettings): Promise<void> {
  const { error } = await supabase.from('settings').upsert({ key: KEY, value: JSON.stringify(s) });
  if (error) throw new Error(`не удалось сохранить настройки relay: ${error.message}`);
}

// Ссылка для подписки: Москва (relay). Общий UUID для всех пользователей.
export function buildRelayLink(s: RelaySettings, remark = 'MSK_AMS'): string {
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'reality',
    sni: s.sni,
    fp: 'chrome',
    pbk: s.publicKey,
    sid: s.shortId,
    type: 'tcp',
    flow: 'xtls-rprx-vision',
  });
  return `vless://${s.uuid}@${s.ip}:${s.port}?${q.toString()}#${encodeURIComponent(remark)}`;
}

export function buildRelayGrpcLink(s: RelaySettings, remark = 'MSK_AMS_gRPC'): string {
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'reality',
    sni: 'www.microsoft.com',
    fp: 'chrome',
    pbk: s.publicKey,
    sid: s.shortId,
    type: 'grpc',
    serviceName: 'link',
  });
  return `vless://${s.uuid}@${s.ip}:${s.port}?${q.toString()}#${encodeURIComponent(remark)}`;
}

export function buildRelayXhttpLink(s: RelaySettings, remark = 'MSK_AMS_XHTTP'): string {
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'reality',
    sni: 'www.samsung.com',
    fp: 'chrome',
    pbk: s.publicKey,
    sid: s.shortId,
    type: 'xhttp',
    path: '/xhttp',
    host: 'www.samsung.com',
    mode: 'auto',
  });
  return `vless://${s.uuid}@${s.ip}:${s.port}?${q.toString()}#${encodeURIComponent(remark)}`;
}

export function buildRelayWsLink(s: RelaySettings, remark = 'MSK_AMS_WS'): string {
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: 'izinet.online',
    fp: 'chrome',
    type: 'ws',
    host: 'izinet.online',
    path: '/izinet-ws',
    alpn: 'http/1.1',
    allowInsecure: '1',
  });
  return `vless://${s.uuid}@${s.ip}:${s.port}?${q.toString()}#${encodeURIComponent(remark)}`;
}

export function isRelayLinkUsable(s: RelaySettings | null): boolean {
  return Boolean(s && s.cascade !== false && s.ip && s.uuid && s.publicKey && s.shortId);
}
