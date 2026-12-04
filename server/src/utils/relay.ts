import { supabase } from '../services/supabase';

export interface RelaySettings {
  ip: string;
  port: number;
  sni: string;
  publicKey: string;
  shortId: string;
  uuid: string;
}

const KEY = 'RELAY_CASCADE';

export async function getRelaySettings(): Promise<RelaySettings | null> {
  try {
    const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
    if (!data?.value) return null;
    const v = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
    if (!v?.ip || !v?.uuid || !v?.publicKey || !v?.shortId) return null;
    return { ip: v.ip, port: Number(v.port) || 10443, sni: v.sni || 'dl.google.com', publicKey: v.publicKey, shortId: v.shortId, uuid: v.uuid };
  } catch {
    return null;
  }
}

export async function saveRelaySettings(s: RelaySettings): Promise<void> {
  const { error } = await supabase.from('settings').upsert({ key: KEY, value: JSON.stringify(s) });
  if (error) throw new Error(`не удалось сохранить настройки relay: ${error.message}`);
}

// Ссылка для подписки: Москва (relay). Общий UUID для всех пользователей.
export function buildRelayLink(s: RelaySettings, remark = 'izinet_Moscow_Amsterdam'): string {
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
