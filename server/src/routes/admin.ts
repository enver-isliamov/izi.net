import { Router } from 'express';
import { execSync, exec } from 'child_process';
import fs from 'fs';
import path from 'path';
import { supabase } from '../services/supabase';
import { adminOnly } from '../utils/auth';
import { getXuiForServer } from '../services/xui.service';
import { AwgService } from '../services/awg.service';
import { MaintenanceService } from '../services/maintenance.service';
import { parseVpnDevices, VpnDevice, getPublishedVlessPorts } from '../utils/vpn';
import { RelayService, isValidHost, isValidPort, validateUpstream } from '../services/relay.service';
import { saveRelaySettings, getRelaySettings } from '../utils/relay';
import { mapExitInbound, ExitInboundInfo } from '../utils/exitinbound';

import { getRequestConfig } from '../utils/axios';
import { restartContainer } from '../utils/docker';
import axios from 'axios';
import http from 'http';
import net from 'net';
import crypto from 'crypto';
import { paymentService } from '../services/payment.service';

const router = Router();

const DEFAULT_SETTINGS: Record<string, string> = {
  MONTHLY_PRICE: '100',
  ROUTER_MONTHLY_PRICE: '200',
  PUBLIC_URL: process.env.PUBLIC_URL || 'https://izinet.online',
  ENOT_MERCHANT_ID: process.env.ENOT_MERCHANT_ID || '',
  ENOT_SECRET_KEY: process.env.ENOT_SECRET_KEY || '',
  ENOT_SECRET_KEY2: process.env.ENOT_SECRET_KEY2 || process.env.ENOT_SECRET_KEY || '',
  PROMO_CODES_ENABLED: 'true',
  PROMO_CODES_LIST: '',
  UNIVERSAL_LINK_STATUS: 'all',
  WS_FALLBACK_LINK: process.env.WS_FALLBACK_LINK || ''
};

const isMissingTableError = (err?: { code?: string; message?: string } | null) =>
  err?.code === '42P01' || /relation .* does not exist|Could not find the table/i.test(err?.message || '');

async function readSettingsRows() {
  const { data, error } = await supabase.from('settings').select('key,value,updated_at');
  if (error) {
    if (isMissingTableError(error)) {
      return {
        rows: Object.entries(DEFAULT_SETTINGS).map(([key, value]) => ({ key, value, source: process.env[key] ? 'env' : 'default' })),
        tableOk: false
      };
    }
    throw error;
  }

  const dbMap: Record<string, string> = {};
  data?.forEach((row: any) => { dbMap[row.key] = row.value; });
  return {
    rows: Object.entries({ ...DEFAULT_SETTINGS, ...dbMap }).map(([key, value]) => ({ key, value, source: dbMap[key] !== undefined ? 'db' : (process.env[key] ? 'env' : 'default') })),
    tableOk: true
  };
}

function settingMeta(rows: Array<{ key: string; value: string; source?: string }>, key: string) {
  const row = rows.find((item) => item.key === key);
  return { len: row?.value?.length || 0, source: row?.source || 'missing' };
}

function pickDefined<T extends Record<string, unknown>>(payload: T) {
  return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
}

router.get('/diag', adminOnly, async (req: any, res) => {
  try {
    const { rows, tableOk } = await readSettingsRows();
    const settingsMap: Record<string, string> = {};
    rows.forEach((s) => { settingsMap[s.key] = s.value; });

    res.json({
      role: req.user?.role || 'admin',
      database: { settingsTableOk: tableOk },
      settings: settingsMap,
      enot: {
        merchantId: settingMeta(rows, 'ENOT_MERCHANT_ID'),
        secretKey: settingMeta(rows, 'ENOT_SECRET_KEY'),
        secretKey2: settingMeta(rows, 'ENOT_SECRET_KEY2')
      }
    });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.get('/settings', adminOnly, async (req, res) => {
  try {
    const { rows, tableOk } = await readSettingsRows();
    res.setHeader('X-Settings-Table', tableOk ? 'ok' : 'missing');
    res.json(rows);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/settings', adminOnly, async (req, res) => {
  try {
    const settings = Array.isArray(req.body?.settings) ? req.body.settings : [];
    const rows = settings
      .filter((item: any) => typeof item?.key === 'string')
      .map((item: any) => ({ key: item.key, value: String(item.value ?? ''), updated_at: new Date().toISOString() }));

    if (rows.length === 0) return res.status(400).json({ error: 'No settings provided' });

    const { error } = await supabase.from('settings').upsert(rows, { onConflict: 'key' });
    if (error) {
      if (isMissingTableError(error)) {
        return res.status(503).json({ error: 'table_not_found', message: 'Settings table is missing in Supabase.' });
      }
      throw error;
    }
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.get('/servers', adminOnly, async (req, res) => {
  try {
    const { data: servers } = await supabase.from('vpn_servers').select('*').order('created_at', { ascending: false });
    
    // ADMIN-006: Быстро считаем статистику из БД без подключения к X-UI
    const enrichedServers = await Promise.all((servers || []).map(async (server: any) => {
      try {
        const { count: totalUsers } = await supabase
          .from('subscriptions')
          .select('*', { count: 'exact', head: true })
          .eq('server_id', server.id)
          .eq('status', 'active');

        return {
          ...server,
          total_users: totalUsers || 0,
          xui_total_clients: 0,
          online_users: 0
        };
      } catch (e) {
        return { ...server, total_users: 0, xui_total_clients: 0, online_users: 0 };
      }
    }));

    res.json(enrichedServers);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});


router.get('/servers/health', adminOnly, async (req, res) => {
  try {
    const { data: servers, error } = await supabase.from('vpn_servers').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    
    // Быстрая проверка health с таймаутом 3 секунды на сервер
    const health = await Promise.all((servers || []).map(async (server: any) => {
      try {
        const { instance } = await getXuiForServer(server.id);
        const online = await Promise.race([
          instance.checkHealth(),
          new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
        ]);
        return { id: server.id, online, status: online ? 'ok' : 'error' };
      } catch (err: any) {
        return { id: server.id, online: false, status: 'error', error: err.message };
      }
    }));
    res.json(health);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.get('/servers/diag', adminOnly, async (req, res) => {
  try {
    const { data: servers, error } = await supabase.from('vpn_servers').select('*').eq('is_active', true).order('created_at', { ascending: false });
    if (error) throw error;

    const results = [];
    for (const server of (servers || [])) {
      try {
        const { instance } = await getXuiForServer(server.id);
        const inbounds = await instance.getInbounds();
        const realityInbound = inbounds.find((i: any) => {
          let ss = i.streamSettings;
          if (typeof ss === 'string') ss = JSON.parse(ss);
          return ss.security === 'reality';
        });

        if (!realityInbound) {
          results.push({ id: server.id, name: server.name, status: 'warning', message: 'Reality inbound не найден' });
          continue;
        }

        let ss: any = realityInbound.streamSettings;
        if (typeof ss === 'string') ss = JSON.parse(ss);

        const realitySettings = ss.realitySettings || {};
        const rs = realitySettings.settings || realitySettings;

        const sni = (rs.serverNames?.[0] || realitySettings.serverNames?.[0]) || '';
        const pbk = rs.publicKey || realitySettings.publicKey || '';
        const sid = (rs.shortIds?.[0] || realitySettings.shortIds?.[0]) || '';

        const issues: string[] = [];
        if (!sni) issues.push('SNI (Server Names) пуст');
        if (!pbk) issues.push('Public Key пуст');
        if (!sid) issues.push('Short IDs пуст');
        if (sni && /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(sni)) issues.push('SNI не может быть IP-адресом');

        results.push({
          id: server.id,
          name: server.name,
          status: issues.length > 0 ? 'error' : 'ok',
          details: { sni, pbk, sid, port: realityInbound.port },
          issues
        });
      } catch (err: any) {
        results.push({ id: server.id, name: server.name, status: 'offline', message: err.message });
      }
    }
    res.json(results);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/servers', adminOnly, async (req, res) => {
  try {
    const payload = pickDefined({
      name: req.body?.name,
      ip: req.body?.ip,
      domain: req.body?.domain || null,
      api_port: Number(req.body?.api_port || 2053),
      username: req.body?.username,
      password: req.body?.password,
      location_code: req.body?.location_code || 'DE',
      is_active: req.body?.is_active ?? true
    });
    const { data, error } = await supabase.from('vpn_servers').insert(payload).select('*').single();
    if (error) throw error;
    res.json(data);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.put('/servers/:id', adminOnly, async (req, res) => {
  try {
    const payload = pickDefined({
      name: req.body?.name,
      ip: req.body?.ip,
      domain: req.body?.domain,
      api_port: req.body?.api_port !== undefined ? Number(req.body.api_port) : undefined,
      username: req.body?.username,
      password: req.body?.password,
      location_code: req.body?.location_code,
      is_active: req.body?.is_active
    });
    const { error } = await supabase.from('vpn_servers').update(payload).eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.delete('/servers/:id', adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    // 1. Отвязываем подписки от удаляемого сервера (ставим server_id = null), чтобы не нарушать foreign key constraint
    await supabase.from('subscriptions').update({ server_id: null }).eq('server_id', id);
    
    // 2. Удаляем специфичные правила маршрутизации для этого сервера (если были)
    try {
      await supabase.from('vpn_routing_rules').delete().eq('server_id', id);
    } catch (_) {}

    // 3. Удаляем сам сервер из таблицы vpn_servers
    const { error } = await supabase.from('vpn_servers').delete().eq('id', id);
    if (error) throw error;
    res.json({ success: true, message: 'Сервер успешно удален' });
  } catch (err: any) { 
    console.error(`[DeleteServer] Error deleting server ${req.params.id}:`, err);
    res.status(500).json({ error: err.message }); 
  }
});

router.post('/servers/:id/backup', adminOnly, async (req, res) => {
  const { id } = req.params;
  try {
    const { instance, server } = await getXuiForServer(id);
    if (!server) return res.status(404).json({ error: 'Server not found' });

    console.log(`[Backup] Starting cloud backup for server: ${server.name} (${id})`);
    
    const inbounds = await instance.getInbounds();
    if (!inbounds || inbounds.length === 0) {
      return res.status(400).json({ error: 'На сервере не найдено инбаундов для бэкапа.' });
    }

    const settings = await instance.getSettings();
    const xrayTemplateConfig = settings.xrayTemplateConfig || null;

    const { error } = await supabase
      .from('vpn_servers')
      .update({ 
        xui_config_state: { 
          inbounds: inbounds, 
          xrayTemplateConfig: xrayTemplateConfig,
          backup_at: new Date().toISOString(),
          server_name: server.name,
          ip: server.ip
        } 
      })
      .eq('id', id);

    if (error) throw error;

    res.json({ 
      success: true, 
      message: 'Конфигурация сервера успешно сохранена в Supabase',
      inbounds_count: inbounds.length,
      has_xray_config: !!xrayTemplateConfig
    });
  } catch (err: any) {
    console.error(`[AdminBackup] Error for server ${id}:`, err.message);
    res.status(500).json({ error: 'Ошибка при создании бэкапа: ' + err.message });
  }
});

router.post('/servers/:id/check', adminOnly, async (req, res) => {
  try {
    const { instance } = await getXuiForServer(req.params.id);
    const online = await instance.checkHealth();
    res.json({ status: online ? 'ok' : 'error', online });
  } catch (err: any) { res.json({ status: 'error', message: err.message }); }
});

router.post('/servers/:id/restore', adminOnly, async (req, res) => {
  const { id } = req.params;
  const { sourceId } = req.body || {};
  try {
    const { instance, server } = await getXuiForServer(id);
    if (!server) return res.status(404).json({ error: 'Server not found' });

    console.log(`[Restore] Starting cloud restore for server: ${server.name} (${id}) ${sourceId ? `from source server ID: ${sourceId}` : ''}`);
    
    let configState: any;
    if (sourceId) {
      const { data: sourceServer, error: sErr } = await supabase
        .from('vpn_servers')
        .select('xui_config_state, name')
        .eq('id', sourceId)
        .maybeSingle();
      
      if (sErr) throw sErr;
      if (!sourceServer?.xui_config_state?.inbounds) {
        return res.status(400).json({ error: `В базе нет инбаундов для сервера-источника ${sourceServer?.name || sourceId}. Сделайте бэкап с него сначала.` });
      }
      configState = sourceServer.xui_config_state;
    } else {
      if (!server.xui_config_state?.inbounds) {
        return res.status(400).json({ error: 'В базе нет инбаундов для этого сервера. Сделайте бэкап сначала.' });
      }
      configState = server.xui_config_state;
    }
    
    const inbounds = configState.inbounds;
    
    await instance.login(true);

    const existingInbounds = await instance.getInbounds();
    
    let restoredCount = 0;
    for (const inbound of inbounds) {
      const exists = existingInbounds.find((ei: any) => ei.port === inbound.port && ei.protocol === inbound.protocol);
      if (exists) {
        console.log(`[Restore] Deleting existing inbound on port ${inbound.port}`);
        await instance.deleteInbound(exists.id);
      }
      
      const newInbound = { ...inbound };
      delete (newInbound as any).id;
      (newInbound as any).up = 0;
      (newInbound as any).down = 0;
      
      console.log(`[Restore] Creating inbound: ${inbound.remark} on port ${inbound.port}`);
      await instance.addInbound(newInbound);
      restoredCount++;
    }

    // Restore xrayTemplateConfig via panel HTTP API (works for remote servers too)
    if (configState.xrayTemplateConfig) {
      console.log(`[Restore] Restoring xrayTemplateConfig via panel API...`);
      await instance.updateSettings({ xrayTemplateConfig: configState.xrayTemplateConfig });
      await instance.restartPanel();
      console.log(`[Restore] xrayTemplateConfig restored and panel restarted`);
    } else {
      // No xrayTemplateConfig in backup — still restart to apply inbound changes
      setTimeout(() => {
        console.log(`[Restore] Restarting x3-ui to apply inbound changes...`);
        restartContainer('x3-ui').catch(e => console.error(`[Restore] Restart failed: ${e.message}`));
      }, 1000);
    }

    res.json({
      success: true,
      message: 'Конфигурация (инбаунды, клиенты, xray шаблон) успешно восстановлена.',
      restored_inbounds: restoredCount,
      has_xray_config: !!configState.xrayTemplateConfig
    });
  } catch (err: any) {
    console.error(`[AdminRestore] Error for server ${id}:`, err.message);
    res.status(500).json({ error: 'Ошибка при восстановлении бэкапа: ' + err.message });
  }
});

// Проверка и защита: удаление конфликтующих WireGuard инбаундов из 3x-ui (AWG работает изолированно на хосте)
router.post('/xui/setup-wireguard-inbound', adminOnly, async (_req: any, res) => {
  try {
    const { data: servers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!servers || servers.length === 0) {
      return res.status(404).json({ error: 'Нет активных серверов в базе' });
    }

    const results = [];
    for (const server of servers) {
      try {
        const { instance } = await getXuiForServer(server.id);
        await instance.login(true);
        const inbounds = await instance.getInbounds();
        
        // Поиск и безопасное удаление несовместимых WireGuard инбаундов из 3x-ui, которые ломают Xray
        const brokenWgInbounds = inbounds.filter((ib: any) => 
          ib.protocol === 'wireguard' || 
          (ib.remark && (ib.remark.toLowerCase().includes('wireguard') || ib.remark.toLowerCase().includes('amnezia')))
        );

        let removedCount = 0;
        for (const ib of brokenWgInbounds) {
          try {
            await instance.deleteInbound(ib.id);
            removedCount++;
          } catch (delErr: any) {
            console.warn(`[XUI] Could not delete broken wg inbound ${ib.id}: ${delErr.message}`);
          }
        }

        const awgStatus = AwgService.status();
        results.push({
          server: server.name,
          status: 'cleaned_and_isolated',
          message: removedCount > 0 
            ? `Удалено ${removedCount} конфликтующих инбаундов из 3x-ui. AmneziaWG изолированно работает через системную службу awg0.`
            : '3x-ui чист (AmneziaWG изолированно работает на хосте UDP 51820).',
          awgAvailable: awgStatus.available
        });
      } catch (err: any) {
        results.push({
          server: server.name,
          status: 'error',
          error: err.message
        });
      }
    }

    res.json({ success: true, results });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

async function readExitInbound(serverId: string, inboundId?: number, port = 2443): Promise<ExitInboundInfo> {
  const { instance, server } = await getXuiForServer(serverId);
  const inbounds = await instance.getInbounds();
  const inbound = inbounds.find((item: any) =>
    inboundId ? Number(item.id) === Number(inboundId) : Number(item.port) === Number(port),
  );
  if (!inbound) throw new Error(`inbound ${inboundId || `:${port}`} не найден на ${server.name}`);

  return mapExitInbound(server, inbound);
}

// Читает фактический inbound exit через 3x-ui API: единый источник для формы relay.
router.get('/relay/exit-inbound', adminOnly, async (req: any, res) => {
  try {
    const serverId = String(req.query.serverId || '').trim();
    if (!serverId) return res.status(400).json({ ok: false, error: 'serverId обязателен' });
    const inboundId = req.query.inboundId ? Number(req.query.inboundId) : undefined;
    const port = req.query.port ? Number(req.query.port) : 2443;
    const info = await readExitInbound(serverId, inboundId, port);
    res.json(info);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Настройка relay по SSH. Пароль/ключ используются один раз и не сохраняются/не логируются.
router.post('/relay/provision', adminOnly, async (req: any, res) => {
  try {
    const { ip, sshPort, username, password, privateKey, listenPort, listenHost, sni, upstream, exitServerId, exitInboundId, forceRotate } = req.body || {};
    if (!isValidHost(ip)) {
      return res.status(400).json({ success: false, error: 'Некорректный IP relay' });
    }
    if (!password && !privateKey) {
      return res.status(400).json({ success: false, error: 'Нужен пароль или SSH-ключ' });
    }
    if (!isValidPort(listenPort ?? 10443)) {
      return res.status(400).json({ success: false, error: 'listenPort: ожидается 1..65535' });
    }
    if (upstream) {
      const upstreamErrors = validateUpstream(upstream);
      if (upstreamErrors.length) {
        return res.status(400).json({ success: false, error: 'Некорректные параметры exit', details: upstreamErrors });
      }

      // Если админ выбрал exit-сервер и inbound — сверяем форму с фактическим конфигом.
      // Для ws-tls upstream идёт на izinet-ws.service через Cloudflare, а не на Reality inbound 3x-ui.
      if (exitServerId && upstream.transport !== 'ws-tls') {
        try {
          const actual = await readExitInbound(String(exitServerId), exitInboundId ? Number(exitInboundId) : undefined);
          const expectedFlow = actual.flow || '';
          const gotFlow = upstream.flow === 'none' || !upstream.flow ? '' : String(upstream.flow);
          const mismatches: Record<string, { expected: unknown; got: unknown }> = {};
          const isTunnel = Boolean(upstream.tunnel);
          const compare = (key: string, expected: unknown, got: unknown) => {
            if (String(expected ?? '').toLowerCase() !== String(got ?? '').toLowerCase()) {
              mismatches[key] = { expected, got };
            }
          };
          if (!isTunnel) {
            compare('host', actual.host, upstream.host);
            compare('port', actual.port, upstream.port);
          } else if (actual.headerType !== 'none') {
            return res.status(400).json({
              success: false,
              error: 'EXIT_HEADER_HTTP: Reality+Vision требует tcpSettings.header.type=none. Запустите scripts/fix_exit_2443_header.py на exit или уберите HTTP-заголовок в 3x-ui.',
              details: { headerType: actual.headerType },
            });
          }
          compare('uuid', actual.uuid, upstream.uuid);
          compare('publicKey', actual.publicKey, upstream.publicKey);
          compare('shortId', actual.shortId, upstream.shortId);
          compare('sni', actual.sni, upstream.sni);
          compare('flow', expectedFlow, gotFlow);
          if (Object.keys(mismatches).length) {
            return res.status(400).json({
              success: false,
              error: 'EXIT_INBOUND_MISMATCH: форма relay не совпадает с фактическим inbound exit',
              details: mismatches,
              exitInbound: actual,
            });
          }
        } catch (e: any) {
          return res.status(400).json({ success: false, error: `Не удалось прочитать exit inbound: ${e.message}` });
        }
      }
    }

    const prevRelay = await getRelaySettings();
    const result = await RelayService.provision({
      ip, sshPort, username, password, privateKey, listenPort, listenHost, sni, upstream,
      reuseUuid: prevRelay?.uuid,
      forceRotate: Boolean(forceRotate),
    });
    await saveRelaySettings({
      ip: result.ip,
      port: 48390 /* публичный порт: NAT → 22 → haproxy → 10443 */,
      sni: result.sni,
      publicKey: result.publicKey,
      shortId: result.shortId,
      uuid: result.uuid,
      cascade: result.cascade,
      cascadeError: result.cascadeError,
      lastProbeAt: new Date().toISOString(),
      exitHost: upstream?.host,
      exitPort: upstream?.port,
      tunnel: Boolean(upstream?.tunnel),
    });
    res.json({
      success: true,
      ...result,
      subscriptionUpdated: true,
      subscriptionNote: result.cascade
        ? 'Подписка обновлена: relay-профиль рабочий'
        : 'Relay работает в direct-режиме; relay-профиль помечен как нерабочий и не должен попадать первым в подписку',
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/system/sync-servers', adminOnly, async (req, res) => {
  try {
    await MaintenanceService.syncAllServers();
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.get('/users', adminOnly, async (req: any, res) => {
  try {
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    // ADMIN-004: Запрашиваем users и отдельно активные subscriptions для корректного join
    let query = supabase.from('users').select('*');
    if (rawSearch) {
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const escapedSearch = rawSearch.replace(/[\\%_]/g, '\\$&');
      query = uuidPattern.test(rawSearch)
        ? query.or(`email.ilike.%${escapedSearch}%,id.eq.${rawSearch}`)
        : query.ilike('email', `%${escapedSearch}%`);
    }
    const { data: users, error } = await query.order('created_at', { ascending: false });
    if (error) throw error;

    // Получаем подписки пользователей (активные, триал, лимитированные или последние)
    const userIds = (users || []).map(u => u.id);
    const { data: allSubs } = await supabase
      .from('subscriptions')
      .select('*')
      .in('user_id', userIds)
      .order('created_at', { ascending: false });

    // Маппим наиболее актуальные подписки к пользователям
    const subMap: Record<string, any> = {};
    (allSubs || []).forEach(sub => {
      if (!subMap[sub.user_id]) {
        subMap[sub.user_id] = sub;
      } else if (['active', 'trial', 'limited'].includes(sub.status) && !['active', 'trial', 'limited'].includes(subMap[sub.user_id].status)) {
        subMap[sub.user_id] = sub;
      }
    });

    const { data: balances } = await supabase.from('balances').select('*');
    const balanceMap: any = {};
    balances?.forEach(b => balanceMap[b.user_id] = b.amount);

    res.json(users.map((u: any) => ({
      ...u,
      balance: balanceMap[u.id] || 0,
      active_subscription: subMap[u.id] || null
    })));
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ADMIN-CREATE-001: создание пользователя (модалка CreateUserModal)
router.post('/users/create', adminOnly, async (req: any, res) => {
  try {
    const { email, password, initialBalance = '0', createSubscription, serverId, trafficLimitMb, periodMonths, days: customDays, deviceLimit: customDeviceLimit, planType: customPlanType } = req.body || {};
    if (!email || typeof email !== 'string' || !email.includes('@')) return res.status(400).json({ error: 'Введите корректный Email' });
    const genPassword = password || (crypto.randomBytes(6).toString('hex') + 'A1!');
    const { data: created, error } = await supabase.auth.admin.createUser({ email, password: genPassword, email_confirm: true });
    if (error) throw error;
    const uid = created.user.id;
    const balance = Number(initialBalance) || 0;
    if (balance > 0) {
      await supabase.from('balances').upsert({ user_id: uid, amount: balance, currency: 'RUB', updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    }
    let provisioningFailed = false;
    if (createSubscription) {
      const days = parseInt(customDays) || (parseInt(periodMonths) || 1) * 30;
    const deviceLimit = Math.max(1, Math.min(20, parseInt(customDeviceLimit) || 2));
    const planType = customPlanType === 'trial' ? 'trial' : 'basic';
    const subStatus = 'active';
      const expiresAtMs = Date.now() + days * 86400000;
      const limitMb = parseInt(trafficLimitMb) || 102400;
      // ADMIN-CREATE-002: провижининг VPN-ключей (как в ADMIN-011), чтобы подписка не была пустой
      const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
      const pEmail = `user_${uid.slice(0, 8)}_${Math.random().toString(36).substring(2, 6)}_0`;
      const pUuid = crypto.randomUUID();
      const devices: any[] = [];
      for (const server of (activeServers || [])) {
        try {
          const { instance, server: serverData } = await getXuiForServer(server.id);
          let inboundId = serverData.inbound_id || 0;
          if (!inboundId || inboundId <= 0) {
            try {
              const inbounds = await instance.getInbounds();
              const realityInbound = inbounds.find((ib: any) => {
                try { const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {}); return ss.security === 'reality' && ib.port === 443; } catch { return false; }
              });
              if (realityInbound) inboundId = realityInbound.id;
            } catch (e) {}
          }
          const rawConfig = await instance.addClient(pEmail, pUuid, inboundId, expiresAtMs, limitMb * 1024 * 1024);
          if (rawConfig) {
            devices.push({
              id: `dev_${Date.now()}`, label: 'Устройство 1',
              config: rawConfig.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`),
              email: pEmail, uuid: pUuid, expiresAt: new Date(expiresAtMs).toISOString(),
              serverType: 'WIFI', trafficUsedBytes: 0, serverId: server.id
            });
          }
        } catch (e: any) {
          console.warn(`⚠️ [Admin] users/create provisioning failed on ${server.name}: ${e.message}`);
        }
      }
      const { data: newSub, error: subErr } = await supabase.from('subscriptions').insert({
        user_id: uid, server_id: serverId || activeServers?.[0]?.id || null, plan_type: planType, status: subStatus,
        traffic_limit_mb: limitMb, traffic_used_mb: 0, device_limit: deviceLimit,
        period_months: parseInt(periodMonths) || 1, expires_at: new Date(expiresAtMs).toISOString(),
        v2ray_config: JSON.stringify(devices)
      }).select('id').single();
      if (subErr) throw subErr;
      provisioningFailed = devices.length === 0;
    }
    res.json({ success: true, user: { id: uid, email: created.user.email }, password: genPassword, provisioningFailed });
  } catch (err: any) {
    if (/already registered|duplicate/i.test(err.message || '')) return res.status(409).json({ error: 'Пользователь с таким email уже существует' });
    res.status(500).json({ error: err.message });
  }
});

// ADMIN-011: Выдача подписки пользователю из админки
router.post('/users/:userId/subscription', adminOnly, async (req, res) => {
  const { userId } = req.params;
  const { serverId, periodMonths, trafficLimitMb, days: customDays, deviceLimit: customDeviceLimit, planType: customPlanType } = req.body;
  try {
    const { data: user, error: userErr } = await supabase.from('users').select('*').eq('id', userId).maybeSingle();
    if (userErr || !user) return res.status(404).json({ error: 'User not found' });

    const days = parseInt(customDays) || (parseInt(periodMonths) || 1) * 30;
    const deviceLimit = Math.max(1, Math.min(20, parseInt(customDeviceLimit) || 2));
    const planType = customPlanType === 'trial' ? 'trial' : 'basic';
    const subStatus = 'active';
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + days);

    // Шаг 1: Проверяем есть ли уже подписка у пользователя
    const { data: existingSub } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    let subId: string;

    if (existingSub) {
      // Шаг 2a: Обновляем существующую подписку
      const { error: updateErr } = await supabase.from('subscriptions').update({
        status: subStatus,
        plan_type: planType,
        device_limit: deviceLimit,
        expires_at: expiresAt.toISOString(),
        traffic_limit_mb: parseInt(trafficLimitMb) || 102400,
        traffic_used_mb: 0,
        server_id: serverId || existingSub.server_id,
        v2ray_config: '[]',
        updated_at: new Date().toISOString()
      }).eq('id', existingSub.id);
      if (updateErr) throw updateErr;
      subId = existingSub.id;
    } else {
      // Шаг 2b: Создаём новую подписку
      const { data: newSub, error: insertErr } = await supabase.from('subscriptions').insert({
        user_id: userId,
        server_id: serverId,

        status: subStatus,
        plan_type: planType,
        device_limit: deviceLimit,
        traffic_limit_mb: parseInt(trafficLimitMb) || 102400,
        traffic_used_mb: 0,

        period_months: parseInt(periodMonths) || 1,
        expires_at: expiresAt.toISOString(),
        v2ray_config: '[]'
      }).select('*').single();
      if (insertErr) throw insertErr;
      subId = newSub.id;
    }

    // Шаг 3: Создать VPN ключи на всех активных серверах
    const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    const limitBytes = (parseInt(trafficLimitMb) || 102400) * 1024 * 1024;
    const expiresAtMs = expiresAt.getTime();

    const email = `user_${userId.slice(0, 8)}_${Math.random().toString(36).substring(2, 6)}_0`;
    const uuid = crypto.randomUUID();
    const devices: any[] = [];

    for (const server of (activeServers || [])) {
      try {
        const { instance, server: serverData } = await getXuiForServer(server.id);
              let inboundId = serverData.inbound_id || 0;
              if (!inboundId || inboundId <= 0) {
                try {
                  const inbounds = await instance.getInbounds();
                  const realityInbound = inbounds.find((ib: any) => {
                    try { const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {}); return ss.security === 'reality' && ib.port === 443; } catch { return false; }
                  });
                  if (realityInbound) inboundId = realityInbound.id;
                } catch (e) {}
              }
        const rawConfig = await instance.addClient(email, uuid, inboundId, expiresAtMs, limitBytes);
        if (rawConfig) {
          devices.push({
            id: `dev_${Date.now()}`,
            label: 'Устройство 1',
            config: rawConfig.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`),
            email,
            uuid,
            expiresAt: expiresAt.toISOString(),
            serverType: 'WIFI',
            trafficUsedBytes: 0,
            serverId: server.id
          });
        }
        // ADMIN-013: Автоматический backup inbound'ов после addClient
        try {
          const inbounds = await instance.getInbounds();
          await supabase.from('vpn_servers').update({
            xui_config_state: {
              inbounds: inbounds,
              backup_at: new Date().toISOString(),
              server_name: server.name,
              ip: server.ip
            }
          }).eq('id', server.id);
        } catch (backupErr: any) {
          console.warn(`⚠️ [Admin] Backup failed for ${server.name}: ${backupErr.message}`);
        }
      } catch (e: any) {
        console.warn(`⚠️ [Admin] Failed to provision on ${server.name}: ${e.message}`);
      }
    }

    // Шаг 4: Обновить подписку с конфигами
    if (devices.length > 0) {
      await supabase.from('subscriptions').update({
        v2ray_config: JSON.stringify(devices)
      }).eq('id', subId);
    }

    res.json({ success: true, subscriptionId: subId, devices: devices.length });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ADMIN-014: Продление подписки прямо из карточки пользователя.
// Аддитивно: срок = max(сейчас, текущий срок) + N месяцев; ключи, устройства и трафик сохраняются.
// Срок проставляется всем клиентам подписки во включённых инбаундах (включая копии вида email_порт).
// Если клиента в панели уже нет (например, истёкшую подписку почистил maintenance) — он пересоздаётся
// с тем же uuid, поэтому выданные пользователю ссылки продолжают работать.
router.post('/users/:userId/subscription/extend', adminOnly, async (req, res) => {
  const { userId } = req.params;
  const monthsRaw = parseInt(String(req.body?.months ?? '1'), 10);
  const months = Number.isFinite(monthsRaw) ? Math.min(36, Math.max(1, monthsRaw)) : 1;
  const addTrafficGb = Number(req.body?.addTrafficGb) || 0;
  const resetTraffic = req.body?.resetTraffic === true;

  try {
    const { data: sub, error: subErr } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (subErr) throw subErr;
    if (!sub) {
      return res.status(404).json({ error: 'У пользователя нет подписки — сначала выдайте подписку.', needCreate: true });
    }

    const now = Date.now();
    const currentMs = sub.expires_at ? new Date(sub.expires_at).getTime() : now;
    const newExpiryMs = Math.max(now, currentMs) + months * 30 * 24 * 60 * 60 * 1000;
    const newExpiryIso = new Date(newExpiryMs).toISOString();
    const trafficLimitMb = (parseInt(String(sub.traffic_limit_mb)) || 102400) + Math.round(addTrafficGb * 1024);
    const limitBytes = trafficLimitMb * 1024 * 1024;

    const parseJsonSafe = (v: any): any => {
      if (v == null) return {};
      if (typeof v === 'object') return v;
      try { return JSON.parse(v); } catch { return {}; }
    };

    let devices: any[] = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type) as any[];
    const synced: string[] = [];
    const recreated: string[] = [];
    const failed: string[] = [];

    const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);

    for (const device of devices) {
      const email = String(device.email || '');
      if (!email) { failed.push(String(device.label || device.id || 'без email')); continue; }

      const candidates = device.serverId
        ? (activeServers || []).filter((s: any) => s.id === device.serverId)
        : (activeServers || []);
      if (candidates.length === 0) { failed.push(`${email} (сервер устройства не найден)`); continue; }

      let done = 0;
      let lastErr = '';

      for (const server of candidates) {
        try {
          const { instance } = await getXuiForServer(server.id);
          const inbounds = await instance.getInbounds();

          // Все клиенты подписки в этом сервере: точное совпадение email и копии вида email_<порт>.
          const targets: Array<{ inboundId: number; email: string }> = [];
          for (const ib of inbounds) {
            if (!ib.enable) continue;
            const clients = parseJsonSafe(ib.settings).clients;
            if (!Array.isArray(clients)) continue;
            for (const cl of clients) {
              const clEmail = String(cl?.email || '');
              if (!clEmail) continue;
              if (clEmail === email || clEmail.startsWith(`${email}_`)) targets.push({ inboundId: ib.id, email: clEmail });
            }
          }
          if (targets.length === 0) continue;

          for (const target of targets) {
            let ok = false;
            try {
              ok = await instance.updateClient(target.email, device.uuid, target.inboundId, newExpiryMs, limitBytes);
            } catch (e: any) { lastErr = e.message; }
            if (!ok) {
              try {
                const raw = await instance.addClient(target.email, device.uuid, target.inboundId, newExpiryMs, limitBytes);
                ok = !!raw;
                if (ok) recreated.push(target.email);
              } catch (e: any) { lastErr = e.message; }
            }
            if (ok) {
              done++;
              if (resetTraffic) {
                try { await instance.resetClientTraffic(target.inboundId, target.email); } catch (e: any) { lastErr = e.message; }
              }
            } else if (!lastErr) {
              lastErr = 'панель не подтвердила обновление';
            }
          }
        } catch (e: any) {
          lastErr = e.message;
        }
      }

      if (done > 0) synced.push(email);
      else failed.push(`${email}${lastErr ? ' (' + lastErr + ')' : ''}`);
    }

    devices = devices.map((d) => ({ ...d, expiresAt: newExpiryIso }));

    const { error: updErr } = await supabase.from('subscriptions').update({
      expires_at: newExpiryIso,
      status: 'active',
      traffic_limit_mb: trafficLimitMb,
      v2ray_config: JSON.stringify(devices),
      ...(resetTraffic ? { traffic_used_mb: 0 } : {}),
      updated_at: new Date().toISOString()
    }).eq('id', sub.id);
    if (updErr) throw updErr;

    try {
      await supabase.from('transactions').insert({
        user_id: userId,
        amount: 0,
        type: 'subscription_extend',
        description: `Продление подписки на ${months} мес. (админ). Новый срок: ${newExpiryIso.slice(0, 10)}${resetTraffic ? ', трафик сброшен' : ''}`
      });
    } catch (e: any) {
      console.warn(`[Admin] Не удалось записать историю продления: ${e.message}`);
    }

    res.json({
      success: true,
      subscriptionId: sub.id,
      months,
      previousExpiry: sub.expires_at,
      newExpiry: newExpiryIso,
      trafficLimitMb,
      resetTraffic,
      devices: { total: devices.length, synced: synced.length, recreated: recreated.length, failed }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/users/:userId', adminOnly, async (req, res) => {
  const { userId } = req.params;
  const { role, is_pro, universal_access, balance, device_limit } = req.body;
  try {
    if (role !== undefined) {
      const { error } = await supabase.from('users').update({ role }).eq('id', userId);
      if (error) throw error;
    }
    if (device_limit !== undefined) {
      const limit = Math.max(1, Math.min(20, parseInt(String(device_limit)) || 2));
      const { error: dlErr } = await supabase.from('subscriptions').update({ device_limit: limit, updated_at: new Date().toISOString() }).eq('user_id', userId);
      if (dlErr) console.warn(`⚠️ [Admin] Failed to update device_limit: ${dlErr.message}`);
    }

    if (is_pro !== undefined) {
      const { error } = await supabase.from('users').update({ is_pro }).eq('id', userId);
      if (error && !/is_pro|schema cache|column/i.test(error.message || '')) throw error;
      if (error) console.warn(`⚠️ [Admin] users.is_pro unavailable, skipped Pro flag for ${userId}: ${error.message}`);
    }

    if (universal_access !== undefined) {
      const { error } = await supabase.from('users').update({ universal_access }).eq('id', userId);
      if (error && !/universal_access|schema cache|column/i.test(error.message || '')) throw error;
      if (error) console.warn(`⚠️ [Admin] users.universal_access unavailable, skipped universal access for ${userId}: ${error.message}`);
    }

    if (balance !== undefined) {
      const amount = Number(balance);
      if (!Number.isFinite(amount)) return res.status(400).json({ error: 'Invalid balance value' });
      const { error } = await supabase.from('balances').upsert({ user_id: userId, amount, currency: 'RUB', updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (error) throw error;
    }
    if (device_limit !== undefined) {
      const limit = Math.max(1, Math.min(20, parseInt(String(device_limit)) || 2));
      const { error: dlErr } = await supabase.from('subscriptions').update({ device_limit: limit, updated_at: new Date().toISOString() }).eq('user_id', userId);
      if (dlErr) console.warn(`⚠️ [Admin] Failed to update device_limit: ${dlErr.message}`);
    }
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});


router.post('/users/:userId/devices/:deviceId/regenerate', adminOnly, async (req, res) => {
  const { userId, deviceId } = req.params;
  try {
    const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', userId).in('status', ['active', 'trial', 'limited']).maybeSingle();
    if (!sub) return res.status(404).json({ error: 'Subscription not found' });
    const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const targetIdx = devices.findIndex((d) => d.id === deviceId);
    if (targetIdx === -1) return res.status(404).json({ error: 'Device not found' });

    const { data: servers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!servers || servers.length === 0) throw new Error('No active servers');

    const oldDevice = devices[targetIdx];
    const newEmail = `user_${userId.slice(0, 5)}_${Math.random().toString(36).substring(2, 5)}_reg`;
    const newUuid = crypto.randomUUID();
    const limitBytes = (sub.traffic_limit_mb || 102400) * 1024 * 1024;
    const expiresAtMs = new Date(sub.expires_at).getTime();
    const configs: string[] = [];

    for (const server of servers) {
      try {
        const { instance, server: serverData } = await getXuiForServer(server.id);
        
        let inboundId = serverData.inbound_id || 0;
        if (!inboundId || inboundId <= 0) {
          try {
            const inbounds = await instance.getInbounds();
            const realityInbound = inbounds.find((ib: any) => {
              try {
                const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {});
                return ss.security === 'reality' && ib.port === 443;
              } catch { return false; }
            });
            if (realityInbound) inboundId = realityInbound.id;
          } catch (e: any) {
            console.warn(`⚠️ [Admin] Could not auto-detect inbound for ${server.name}: ${e.message}`);
          }
        }

        if (oldDevice.uuid && oldDevice.email) await instance.deleteClient(oldDevice.uuid, oldDevice.email).catch(() => {});
        const cfg = await instance.addClient(newEmail, newUuid, inboundId, expiresAtMs, limitBytes);
        if (cfg) configs.push(cfg.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`));
      } catch (err: any) {
        console.error(`❌ [Admin] regenerate failed on ${server.name}: ${err.message}`);
      }
    }

    if (configs.length === 0) throw new Error('Не удалось связаться ни с одним VPN сервером. Проверьте: 1) 3x-ui панель доступна, 2) Reality inbound создан, 3) сервер "OneD" активен в админке');
    devices[targetIdx] = { ...oldDevice, config: configs.join('\n'), email: newEmail, uuid: newUuid, trafficUsedBytes: 0 };
    const { error } = await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() }).eq('id', sub.id);
    if (error) throw error;
    res.json({ success: true, device: devices[targetIdx] });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.delete('/users/:userId/devices/:deviceId', adminOnly, async (req, res) => {
  const { userId, deviceId } = req.params;
  try {
    const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', userId).eq('status', 'active').maybeSingle();
    if (!sub) return res.status(404).json({ error: 'Subscription not found' });
    const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const targetIdx = devices.findIndex((d) => d.id === deviceId);
    if (targetIdx === -1) return res.status(404).json({ error: 'Device not found' });
    if (targetIdx === 0) return res.status(400).json({ error: 'Нельзя удалить основное устройство' });

    const [target] = devices.splice(targetIdx, 1);
    const { data: servers } = await supabase.from('vpn_servers').select('id').eq('is_active', true);
    for (const server of servers || []) {
      try {
        const { instance } = await getXuiForServer(server.id);
        if (target.uuid && target.email) await instance.deleteClient(target.uuid, target.email).catch(() => {});
      } catch (err) {}
    }

    const { error } = await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() }).eq('id', sub.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/users/:userId/devices', adminOnly, async (req, res) => {
  const { userId } = req.params;
  const { label } = req.body;
  try {
    const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', userId).eq('status', 'active').maybeSingle();
    if (!sub) return res.status(404).json({ error: 'Subscription not found' });
    let devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const { data: servers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!servers || servers.length === 0) throw new Error('No active servers');
    const email = 'user_' + userId.slice(0,5) + '_' + Math.random().toString(36).substring(2,5);
    const uuid = crypto.randomUUID();
    let configs: string[] = [];
    for (const s of servers) {
      try {
        const { instance, server: serverData } = await getXuiForServer(s.id);
        let inboundId = serverData.inbound_id || 0;
        if (!inboundId || inboundId <= 0) {
          try {
            const inbounds = await instance.getInbounds();
            const realityInbound = inbounds.find((ib: any) => {
              try { const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {}); return ss.security === 'reality' && ib.port === 443; } catch { return false; }
            });
            if (realityInbound) inboundId = realityInbound.id;
          } catch (e) {}
        }
        const cfg = await instance.addClient(email, uuid, inboundId, new Date(sub.expires_at).getTime(), 100*1024*1024*1024);
        if (cfg) configs.push(cfg.replace(/(#.*)?$/, '#' + s.name.replace(/\s+/g, '_')));
      } catch (e: any) { }
    }
    const newDev: VpnDevice = {
      id: 'dev_' + Date.now(),
      label: label || 'Device',
      config: configs.join('\n'),
      email,
      uuid,
      expiresAt: sub.expires_at,
      serverType: sub.server_type || 'WIFI',
      trafficUsedBytes: 0,
      serverId: servers[0].id
    };
    devices.push(newDev);
    await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices) }).eq('id', sub.id);
    res.json({ success: true, device: newDev });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.get('/payments', adminOnly, async (req, res) => {
  try {
    const { data } = await supabase.from('payments').select('*, users(email)').order('created_at', { ascending: false });
    // PAY-006: админ-UI читает invoice_id/provider; в БД колонки называются external_id/provider
    const rows = (data || []).map((p: any) => ({ ...p, invoice_id: p.external_id || null, provider: p.provider || 'enot' }));
    res.json(rows);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});


router.post('/payments/check-enot', adminOnly, async (req, res) => {
  try {
    const { paymentId } = req.body;
    const { data: payment, error } = await supabase.from('payments').select('*').eq('id', paymentId).maybeSingle();
    if (error) throw error;
    if (!payment?.external_id) return res.json({ success: true, enotStatus: 'none', message: 'У платежа нет external_id Enot.io' });
    const status = await paymentService.checkEnotStatus(payment.external_id);
    res.json({ success: true, ...status });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/payments/confirm', adminOnly, async (req, res) => {
  try {
    const { paymentId } = req.body;
    const { data: payment, error } = await supabase.from('payments').select('*').eq('id', paymentId).maybeSingle();
    if (error) throw error;
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    await paymentService.processSuccessfulPayment(payment.user_id, Number(payment.amount), payment.id, payment.provider || 'manual-admin');
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/system/sync-all', adminOnly, async (req, res) => {
  MaintenanceService.runFullMaintenance().catch((err) => console.error('❌ [Admin] sync-all failed:', err));
  res.json({ success: true, message: 'Синхронизация запущена' });
});

router.post('/system/sync-routing', adminOnly, async (req, res) => {
  try {
    const { RoutingService } = await import('../services/routing.service');
    const result = await RoutingService.syncAll();
    res.json({ success: true, ...(result || {}) });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

router.post('/system/diagnose-vps', adminOnly, async (req, res) => {
  res.json({ success: true, message: 'Диагностика выполнена', stdout: 'Node API доступен\nDocker/VPS диагностика должна запускаться на сервере деплоя', stderr: '' });
});

router.post('/system/repair-vless', adminOnly, async (req, res) => {
  res.json({ success: true, message: 'Команда ремонта принята', stdout: 'Маршрут API доступен. Для полного ремонта используйте repair_xui.py на VPS.', stderr: '' });
});

// === BACKUP SYSTEM: Создание, список и скачивание резервных копий VPS ===
router.post('/system/backup', adminOnly, async (_req, res) => {
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = fs.existsSync('/opt/izinet_backups') 
      ? '/opt/izinet_backups' 
      : path.join(process.cwd(), 'backups');
    
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const stageDir = path.join('/tmp', `izinet_backup_${Date.now()}`);
    fs.mkdirSync(stageDir, { recursive: true });

    const savedFiles: string[] = [];

    // 1. Копируем x-ui.db
    const xuiPaths = ['/etc/x-ui/x-ui.db', './x-ui.db', '/opt/izinet/x-ui.db', path.join(process.cwd(), 'x-ui.db')];
    for (const p of xuiPaths) {
      if (fs.existsSync(p)) {
        fs.copyFileSync(p, path.join(stageDir, 'x-ui.db'));
        savedFiles.push('x-ui.db (3x-ui SQLite)');
        break;
      }
    }

    // 2. Копируем Hysteria 2 config
    const hysteriaPaths = ['/etc/hysteria/config.yaml', './config.yaml', path.join(process.cwd(), 'config.yaml')];
    for (const p of hysteriaPaths) {
      if (fs.existsSync(p)) {
        fs.copyFileSync(p, path.join(stageDir, 'hysteria_config.yaml'));
        savedFiles.push('hysteria_config.yaml');
        break;
      }
    }

    // 3. Копируем .env
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      fs.copyFileSync(envPath, path.join(stageDir, '.env'));
      savedFiles.push('.env (Environment secrets)');
    }

    // 4. Сохраняем снимок таблиц Supabase (серверы и настройки)
    try {
      const { data: servers } = await supabase.from('vpn_servers').select('*');
      const { data: settings } = await supabase.from('settings').select('*');
      const snapshot = {
        created_at: new Date().toISOString(),
        servers: servers || [],
        settings: settings || []
      };
      fs.writeFileSync(path.join(stageDir, 'database_snapshot.json'), JSON.stringify(snapshot, null, 2), 'utf-8');
      savedFiles.push('database_snapshot.json (Supabase config)');
    } catch (e: any) {
      console.warn('⚠️ [Backup] Failed to dump DB snapshot:', e.message);
    }

    const archiveName = `izinet_backup_${timestamp}.tar.gz`;
    const archivePath = path.join(backupDir, archiveName);

    try {
      execSync(`tar -czf "${archivePath}" -C "${stageDir}" .`, { timeout: 30000 });
    } catch (tarErr: any) {
      // Fallback: create raw json manifest if tar fails
      const manifestPath = path.join(backupDir, `izinet_backup_${timestamp}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify({ savedFiles, timestamp }, null, 2));
    }

    // Очистка stage директории
    fs.rmSync(stageDir, { recursive: true, force: true });

    let fileSize = 0;
    if (fs.existsSync(archivePath)) {
      fileSize = fs.statSync(archivePath).size;
    }

    res.json({
      ok: true,
      filename: archiveName,
      size_bytes: fileSize,
      size_formatted: (fileSize / 1024).toFixed(1) + ' KB',
      saved_files: savedFiles,
      created_at: new Date().toISOString(),
      message: 'Резервная копия успешно создана'
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/system/backups', adminOnly, async (_req, res) => {
  try {
    const backupDir = fs.existsSync('/opt/izinet_backups') 
      ? '/opt/izinet_backups' 
      : path.join(process.cwd(), 'backups');
    
    if (!fs.existsSync(backupDir)) {
      return res.json({ ok: true, backups: [] });
    }

    const files = fs.readdirSync(backupDir)
      .filter(f => f.startsWith('izinet_backup_'))
      .map(filename => {
        const filePath = path.join(backupDir, filename);
        const stats = fs.statSync(filePath);
        return {
          filename,
          size_bytes: stats.size,
          size_formatted: (stats.size / 1024).toFixed(1) + ' KB',
          created_at: stats.mtime.toISOString()
        };
      })
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    res.json({ ok: true, backups: files });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/system/backups/:filename/download', adminOnly, async (req, res) => {
  try {
    const { filename } = req.params;
    // Security check against directory traversal
    const safeFilename = path.basename(filename);
    const backupDir = fs.existsSync('/opt/izinet_backups') 
      ? '/opt/izinet_backups' 
      : path.join(process.cwd(), 'backups');
    
    const filePath = path.join(backupDir, safeFilename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ ok: false, error: 'Файл бэкапа не найден' });
    }

    res.download(filePath, safeFilename);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.delete('/system/backups/:filename', adminOnly, async (req, res) => {
  try {
    const { filename } = req.params;
    const safeFilename = path.basename(filename);
    const backupDir = fs.existsSync('/opt/izinet_backups') 
      ? '/opt/izinet_backups' 
      : path.join(process.cwd(), 'backups');
    
    const filePath = path.join(backupDir, safeFilename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    res.json({ ok: true, message: 'Бэкап удален' });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/system/regenerate-all-links', adminOnly, async (req, res) => {
  try {
    const { data: subs, error: subErr } = await supabase
      .from('subscriptions')
      .select('*')
      .in('status', ['active', 'trial', 'limited']);
    if (subErr) throw subErr;
    if (!subs || subs.length === 0) return res.json({ success: true, updated: 0, message: 'Нет активных подписок' });

    const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!activeServers || activeServers.length === 0) throw new Error('Нет активных VPN серверов');

    let updated = 0;
    let errors = 0;

    for (const sub of subs) {
      try {
        const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
        let changed = false;

        for (const device of devices) {
          if (!device.uuid || !device.email) continue;

          const newConfigLines: string[] = [];
          for (const server of activeServers) {
            try {
              const { instance, server: serverData } = await getXuiForServer(server.id);
        const inboundId = serverData.inbound_id || 0;

              let effectiveInboundId = inboundId;
              try {
                const inbounds = await instance.getInbounds();
                const realityInbound = inbounds.find((ib: any) => {
                  try {
                    const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {});
                    return ss.security === 'reality' && ib.port === 443;
                  } catch { return false; }
                });
                if (realityInbound) effectiveInboundId = realityInbound.id;
              } catch (e) {}

                            let anyLink = false;
              try {
                const inbounds = await instance.getInbounds();
                const pubPorts = await getPublishedVlessPorts();
                const realityInbounds = inbounds.filter((ib: any) => {
                  try {
                    const ss = typeof ib.streamSettings === 'string' ? JSON.parse(ib.streamSettings) : (ib.streamSettings || {});
                    return ss.security === 'reality' && ib.enable !== false && (!pubPorts || pubPorts.includes(ib.port));
                  } catch { return false; }
                });
                for (const ri of realityInbounds) {
                  try {
                    const expMs = device.expiresAt ? new Date(device.expiresAt).getTime() : 0;
                    const inboundEmail = ri.id === effectiveInboundId ? device.email : `${device.email}_${ri.port}`;
                    const existing = await instance.getClientByEmail(ri.id, inboundEmail);
                    if (!existing) await instance.addClient(inboundEmail, device.uuid, ri.id, Number.isFinite(expMs) ? expMs : 0, 0);
                    const rawLink2 = await instance.getInboundLink(ri.id, device.uuid, inboundEmail);
                    if (rawLink2) {
                      newConfigLines.push(rawLink2.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`));
                      anyLink = true;
                    }
                  } catch (e) {}
                }
              } catch (e) {}
              if (!anyLink) {
                const rawLink = await instance.getInboundLink(effectiveInboundId, device.uuid, device.email);
                if (rawLink) {
                  newConfigLines.push(rawLink.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`));
                }
              }
            } catch (e) {}
          }

          if (newConfigLines.length > 0) {
            const newConfig = newConfigLines.join('\n');
            if (device.config !== newConfig) {
              device.config = newConfig;
              changed = true;
            }
          }
        }

        if (changed) {
          await supabase
            .from('subscriptions')
            .update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() })
            .eq('id', sub.id);
          updated++;
        }
      } catch (e: any) {
        console.error(`❌ [Admin] Regenerate failed for sub ${sub.id}:`, e.message);
        errors++;
      }
    }

    res.json({ success: true, updated, errors, total: subs.length });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ADMIN-015: гарантированно развести всех клиентов по всем инбаундам (ручной запуск)
router.post('/system/sync-clients-all-inbounds', adminOnly, async (_req, res) => {
  try {
    const { data: servers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    const { data: subs } = await supabase.from('subscriptions').select('*').in('status', ['active', 'trial', 'limited']);
    const report: Array<{ server: string; device: string; inboundCount: number; added: number[]; existing: number[]; failed: number[] }> = [];

    for (const server of (servers || [])) {
      let targetCount = 0;
      try {
        const { instance } = await getXuiForServer(server.id);
        targetCount = (await instance.getClientInbounds()).length;
        for (const sub of (subs || [])) {
          const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
          const limitBytes = (Number(sub.traffic_limit_mb) || 102400) * 1024 * 1024;
          const expiryTime = new Date(sub.expires_at).getTime();
          for (const device of devices) {
            if (!device.email) continue;
            if (device.serverId && device.serverId !== server.id) continue;
            try {
              const result = await instance.ensureClientInAllInbounds(device.email, device.uuid, expiryTime, limitBytes);
              report.push({
                server: String(server.name || server.id),
                device: device.email,
                inboundCount: targetCount,
                added: result.added,
                existing: result.existing,
                failed: result.failed.map((f: any) => f.inboundId)
              });
            } catch (e: any) {
              report.push({ server: String(server.name || server.id), device: device.email, inboundCount: targetCount, added: [], existing: [], failed: [-1] });
            }
          }
        }
      } catch (e: any) {
        console.warn('[Admin] Все инбаунды: сервер ' + (server.name || server.id) + ' недоступен: ' + e.message);
      }
    }

    const addedTotal = report.reduce((s, r) => s + r.added.length, 0);
    const failedTotal = report.reduce((s, r) => s + r.failed.length, 0);
    res.json({ success: true, devices: report.length, addedTotal, failedTotal, report });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ===== AmneziaWG: статус для админки =====
router.get('/awg/status', adminOnly, async (_req, res) => {
  try {
    res.json(AwgService.fullStatus());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ===== AmneziaWG из админки: устройство управляется как любое другое =====

router.post('/users/:userId/awg/devices', adminOnly, async (req: any, res) => {
  try {
    const { userId } = req.params;
    const label = String(req.body?.label || 'Роутер (AmneziaWG, админ)').slice(0, 60);

    const status = AwgService.status();
    if (!status.available) return res.status(409).json({ error: status.message });

    const { data: sub, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!sub) return res.status(404).json({ error: 'У пользователя нет подписки' });

    const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const name = `awg_${userId.slice(0, 8)}_${crypto.randomBytes(3).toString('hex')}`;
    const { peer, conf } = await AwgService.createPeer(name);

    const device = {
      id: `dev_awg_${Date.now()}`,
      label,
      config: conf,
      email: name,
      uuid: peer.public_key,
      expiresAt: sub.expires_at,
      serverType: 'AWG',
      trafficUsedBytes: 0
    };
    devices.push(device as any);
    await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() }).eq('id', sub.id);

    res.json({ success: true, device, devicesCount: devices.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/users/:userId/awg/devices/:deviceId/config', adminOnly, async (req: any, res) => {
  try {
    const { userId, deviceId } = req.params;
    const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', userId).maybeSingle();
    if (!sub) return res.status(404).json({ error: 'Подписка не найдена' });

    const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const device = devices.find((d) => d.id === deviceId) as any;
    if (!device) return res.status(404).json({ error: 'Устройство не найдено' });
    if (String(device.serverType).toUpperCase() !== 'AWG') return res.status(400).json({ error: 'Это не AmneziaWG-устройство' });

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${String(device.email || 'izinet')}.conf"`);
    res.send(device.config || '');
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/stats', adminOnly, async (req, res) => {
  try {
    const { count } = await supabase.from('users').select('*', { count: 'exact', head: true });
    const { data: subs } = await supabase.from('subscriptions').select('id').eq('status', 'active');
    const { data: paidPayments } = await supabase.from('payments').select('amount').eq('status', 'completed');
    const totalRevenue = (paidPayments || []).reduce((sum, pp) => sum + Number(pp.amount || 0), 0);
    res.json({ totalUsers: count || 0, activeSubscriptions: subs?.length || 0, totalRevenue });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// ADMIN-012: История транзакций пользователя
router.get('/users/:userId/transactions', adminOnly, async (req, res) => {
  try {
    const { userId } = req.params;
    const { data: transactions, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    if (error) throw error;

    const summary = {
      totalDeposits: (transactions || [])
        .filter((t: any) => t.type === 'deposit' && t.status === 'completed')
        .reduce((s: number, t: any) => s + Number(t.amount), 0),
      totalWithdrawals: (transactions || [])
        .filter((t: any) => t.type === 'withdrawal' && t.status === 'completed')
        .reduce((s: number, t: any) => s + Number(t.amount), 0)
    };

    res.json({ transactions: transactions || [], summary });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// === BUG-VPN-01: Диагностика подписки как её видит VPN-клиент ===
router.get('/subscriptions/:id/diagnose', adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: sub, error: subErr } = await supabase.from('subscriptions').select('*').eq('id', id).maybeSingle();
    if (subErr) throw subErr;
    if (!sub) return res.status(404).json({ ok: false, errors: ['Subscription not found'] });

    const warnings: string[] = [];
    const errors: string[] = [];
    const links: any[] = [];
    let ok = true;

    if (sub.status !== 'active') {
      errors.push(`SUB_INACTIVE: status="${sub.status}"`);
      ok = false;
    }

    if (!sub.v2ray_config || !sub.v2ray_config.trim()) {
      errors.push('SUB_EMPTY: v2ray_config is empty');
      ok = false;
    } else {
      let configText = sub.v2ray_config || '';
      let devices: any[] = [];

      try {
        if (configText.startsWith('[')) {
          devices = JSON.parse(configText);
        }
      } catch (e) {
        errors.push(`PARSE_ERROR: ${e}`);
        ok = false;
      }

      if (devices.length === 0 && configText.includes('vless://')) {
        devices = [{ id: 'legacy', config: configText, email: 'legacy', uuid: 'unknown' }];
        warnings.push('LEGACY_FORMAT: v2ray_config is legacy string, not JSON devices');
      }

      const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
      const activeNames = (activeServers || []).map((s: any) => s.name.replace(/\s+/g, '_'));

      for (const device of devices) {
        const deviceLinks = (device.config || '').split('\n').filter((l: string) => l.trim().startsWith('vless://'));

        for (const link of deviceLinks) {
          const linkInfo: any = { link: link.substring(0, 120) + '...', device_id: device.id, email: device.email, uuid: device.uuid, issues: [] };

          const fragment = link.split('#')[1] || '';
          const serverMatch = activeNames.some((name: string) => fragment.includes(name));
          if (activeNames.length > 0 && !serverMatch) {
            linkInfo.issues.push('SERVER_NOT_ACTIVE: fragment does not match any active server');
          }

          const queryStr = link.split('?')[1] || '';
          const params = new URLSearchParams(queryStr);

          const sec = params.get('security');
          if (sec !== 'reality') linkInfo.issues.push(`LINK_NOT_REALITY: security=${sec}`);
          const pbk = params.get('pbk');
          if (!pbk) linkInfo.issues.push('MISSING_PBK');
          const sid = params.get('sid');
          if (!sid) linkInfo.issues.push('MISSING_SID');
          const sni = params.get('sni');
          if (!sni) linkInfo.issues.push('MISSING_SNI');
          const fp = params.get('fp');
          if (!fp) linkInfo.issues.push('MISSING_FP');
          const flow = params.get('flow');
          if (flow !== 'xtls-rprx-vision') linkInfo.issues.push(`BAD_FLOW: ${flow}`);
          const type = params.get('type');
          if (type !== 'tcp' && type !== 'ws') linkInfo.issues.push(`UNEXPECTED_TYPE: ${type}`);

          const hostPort = link.split('@')[1]?.split('?')[0] || '';
          const host = hostPort.split(':')[0];
          const port = parseInt(hostPort.split(':')[1] || '0');
          linkInfo.host = host;
          linkInfo.port = port;

          if (!host) linkInfo.issues.push('MISSING_HOST');
          if (!port || port < 1) linkInfo.issues.push('MISSING_PORT');

          if (linkInfo.issues.length > 0) ok = false;
          links.push(linkInfo);
        }

          if (device.uuid && device.uuid !== 'unknown') {
          for (const server of activeServers || []) {
            try {
              const { instance } = await getXuiForServer(server.id);
              const inbounds = await instance.getInbounds();
              let found = false;
              for (const ib of inbounds) {
                const settings = JSON.parse(ib.settings || '{}');
                const client = (settings.clients || []).find((c: any) => c.id === device.uuid || c.email === device.email);
                if (client) {
                  found = true;
                  const expMs = client.expiryTime || 0;
                  const now = Date.now();
                  if (expMs > 0 && expMs < now) {
                    errors.push(`XUI_EXPIRED: uuid=${device.uuid} server=${server.name} expired=${new Date(expMs).toISOString()}`);
                    ok = false;
                  }
                  if (client.enable === false) {
                    errors.push(`XUI_DISABLED: uuid=${device.uuid} server=${server.name}`);
                    ok = false;
                  }
                  break;
                }
              }
              if (!found) {
                warnings.push(`XUI_CLIENT_NOT_FOUND: uuid=${device.uuid} server=${server.name}`);
              }
            } catch (e: any) {
              warnings.push(`XUI_CHECK_FAILED: server=${server.name} error=${e.message}`);
            }
          }
        }
      }
    }

    if (sub.expires_at && new Date(sub.expires_at) < new Date()) {
      errors.push(`SUB_EXPIRED: expires_at=${sub.expires_at}`);
      ok = false;
    }

    res.json({ ok, subscription_id: id, status: sub.status, expires_at: sub.expires_at, traffic_used_mb: sub.traffic_used_mb, traffic_limit_mb: sub.traffic_limit_mb, links_count: links.length, warnings, errors, links });
  } catch (err: any) { res.status(500).json({ ok: false, errors: [err.message] }); }
});

// === BUG-VPN-06: Расширенная проверка сервера как VPN-ноды ===
router.post('/servers/:id/client-check', adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: server, error } = await supabase.from('vpn_servers').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!server) return res.status(404).json({ ok: false, error: 'Server not found' });

    const checks: any = { panel_ok: false, inbounds: [], reality: null, tcp_reachable: false, public_host: server.domain || server.ip, vpn_port: 443, issues: [] };

    try {
      const { instance } = await getXuiForServer(server.id);
      checks.panel_ok = await instance.checkHealth();

      if (checks.panel_ok) {
        const inbounds = await instance.getInbounds();
        checks.inbounds = inbounds.map((ib: any) => ({ id: ib.id, port: ib.port, protocol: ib.protocol, remark: ib.remark, enable: ib.enable }));

        const realityInbound = inbounds.find((ib: any) => {
          try {
            let ss = ib.streamSettings;
            if (typeof ss === 'string') ss = JSON.parse(ss || '{}');
            const portMatch = Number(ib.port) === 443;
            const isReality = ss?.security === 'reality';
            return isReality && portMatch;
          } catch { return false; }
        });

        if (realityInbound) {
          let ss: any = realityInbound.streamSettings;
          if (typeof ss === 'string') {
            try { ss = JSON.parse(ss || '{}'); } catch { ss = {}; }
          }
          const rs = ss.realitySettings || {};
          const s = rs.settings || rs;
          checks.reality = {
            id: realityInbound.id, port: realityInbound.port, network: ss.network || 'tcp',
            publicKey: rs.publicKey || s.publicKey || '', fingerprint: s.fingerprint || rs.fingerprint || 'chrome',
            serverNames: rs.serverNames || (s.serverName ? [s.serverName] : []), shortIds: rs.shortIds || s.shortIds || [],
            spiderX: s.spiderX || rs.spiderX || '', dest: rs.dest || rs.target || ''
          };

          if (!checks.reality.publicKey) { checks.issues.push('REALITY_NO_PBK'); }
          if (!checks.reality.shortIds || checks.reality.shortIds.length === 0) { checks.issues.push('REALITY_NO_SID'); }
          if (!checks.reality.serverNames || (typeof checks.reality.serverNames === 'string' && !checks.reality.serverNames)) { checks.issues.push('REALITY_NO_SNI'); }
        } else {
          checks.issues.push('NO_REALITY_INBOUND_ON_443');
        }

        try {
          const host = (server.public_host || server.domain || server.ip || '').replace(/^https?:\/\//, '').split(':')[0];
          const port = server.vpn_port || 443;
          checks.public_host = host;
          checks.vpn_port = port;
          
          // Check DNS resolution for Cloudflare detection
          try {
            const dns = await import('dns');
            const addresses = await new Promise<string[]>((resolve, reject) => {
              dns.resolve4(host, (err, addrs) => err ? reject(err) : resolve(addrs || []));
            });
            // Cloudflare IP ranges (common ones)
            const cfRanges = ['104.16.', '104.17.', '104.18.', '104.19.', '104.20.', '104.21.', '104.22.', '104.23.', '104.24.', '104.25.', '104.26.', '104.27.', '172.64.', '172.65.', '172.66.', '172.67.', '103.21.244.', '103.22.220.', '103.22.221.', '141.101.', '108.162.', '190.93.', '188.114.', '197.234.', '198.41.'];
            const isCloudflare = addresses.some(addr => cfRanges.some(range => addr.startsWith(range)));
            if (isCloudflare) {
              checks.issues.push('CLOUDFLARE_PROXIED: public_host resolves to Cloudflare IP — VPN Reality will NOT work through CF proxy. Use DNS Only mode.');
            }
          } catch (e) {}
          
          const sock = new net.Socket();
          await new Promise<void>((resolve, reject) => {
            sock.setTimeout(5000);
            sock.connect(port, host, () => { checks.tcp_reachable = true; sock.destroy(); resolve(); });
            sock.on('timeout', () => { sock.destroy(); reject(new Error('timeout')); });
            sock.on('error', (e) => { reject(e); });
          });
        } catch (e: any) {
          checks.tcp_reachable = false;
          checks.issues.push(`PUBLIC_PORT_TIMEOUT: ${e.message}`);
        }
      }
    } catch (e: any) {
      checks.issues.push(`PANEL_ERROR: ${e.message}`);
    }

    const ok = checks.panel_ok && checks.reality && checks.tcp_reachable && checks.issues.length === 0;
    
    // Update health_status in database
    const healthStatus = ok ? 'ok' : (checks.panel_ok ? 'degraded' : 'down');
    await supabase.from('vpn_servers').update({
      health_status: healthStatus,
      last_health_check_at: new Date().toISOString()
    }).eq('id', server.id);

    res.json({ ok, server: { id: server.id, name: server.name, ip: server.ip, domain: server.domain }, health_status: healthStatus, ...checks });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

// === BUG-VPN-02: Регенерация одной подписки ===
router.post('/subscriptions/:id/regenerate', adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: sub, error: subErr } = await supabase.from('subscriptions').select('*').eq('id', id).in('status', ['active', 'trial', 'limited']).maybeSingle();
    if (subErr) throw subErr;
    if (!sub) return res.status(404).json({ ok: false, error: 'Subscription not found' });

    const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
    const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!activeServers || activeServers.length === 0) throw new Error('No active servers');

    let updated = 0;
    let errors = 0;
    for (const device of devices) {
      if (!device.uuid || !device.email) { errors++; continue; }
      const newConfigLines: string[] = [];
      for (const server of activeServers) {
        try {
          const { instance, server: serverData } = await getXuiForServer(server.id);
          const inboundId = serverData.inbound_id || 0;

          let effectiveInboundId = inboundId;
          if (!effectiveInboundId || effectiveInboundId <= 0) {
            const inbounds = await instance.getInbounds();
            const ri = inbounds.find((ib: any) => {
              try { const ss = JSON.parse(ib.streamSettings || '{}'); return ss.security === 'reality' && ib.port === 443; } catch { return false; }
            });
            if (ri) effectiveInboundId = ri.id;
          }

          const rawLink = await instance.getInboundLink(effectiveInboundId, device.uuid, device.email);
          if (rawLink) newConfigLines.push(rawLink.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`));
        } catch (e: any) {
          errors++;
        }
      }
      if (newConfigLines.length > 0) {
        device.config = newConfigLines.join('\n');
        updated++;
      }
    }

    await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() }).eq('id', id);
    res.json({ ok: true, updated, errors, total: devices.length });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

// === BUG-VPN-02: Batch регенерация всех активных подписок ===
router.post('/subscriptions/regenerate-all', adminOnly, async (req, res) => {
  try {
    const { data: subs, error: subErr } = await supabase.from('subscriptions').select('*').in('status', ['active', 'trial', 'limited']);
    if (subErr) throw subErr;
    if (!subs || subs.length === 0) return res.json({ ok: true, updated: 0, total: 0 });

    const { data: activeServers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    if (!activeServers || activeServers.length === 0) throw new Error('No active servers');

    let totalUpdated = 0;
    let totalErrors = 0;
    const report: { subId: string; status: string; updated: boolean; error?: string }[] = [];
    const BATCH = 20;

    for (let i = 0; i < subs.length; i += BATCH) {
      const batch = subs.slice(i, i + BATCH);
      for (const sub of batch) {
        try {
          const devices = parseVpnDevices(sub.v2ray_config, sub.expires_at, sub.server_type);
          let changed = false;
          for (const device of devices) {
            if (!device.uuid || !device.email) continue;
            const newLines: string[] = [];
            for (const server of activeServers) {
              try {
                const { instance, server: serverData } = await getXuiForServer(server.id);
                let effectiveInboundId = serverData.inbound_id || 0;
                if (!effectiveInboundId || effectiveInboundId <= 0) {
                  const inbounds = await instance.getInbounds();
                  const ri = inbounds.find((ib: any) => {
                    try { const ss = JSON.parse(ib.streamSettings || '{}'); return ss.security === 'reality' && ib.port === 443; } catch { return false; }
                  });
                  if (ri) effectiveInboundId = ri.id;
                }
                const rawLink = await instance.getInboundLink(effectiveInboundId, device.uuid, device.email);
                if (rawLink) newLines.push(rawLink.replace(/(#.*)?$/, `#${server.name.replace(/\s+/g, '_')}`));
              } catch (e) {}
            }
            if (newLines.length > 0) {
              const newConfig = newLines.join('\n');
              if (device.config !== newConfig) { device.config = newConfig; changed = true; }
            }
          }
          if (changed) {
            await supabase.from('subscriptions').update({ v2ray_config: JSON.stringify(devices), updated_at: new Date().toISOString() }).eq('id', sub.id);
            totalUpdated++;
            report.push({ subId: sub.id, status: 'updated', updated: true });
          } else {
            report.push({ subId: sub.id, status: 'unchanged', updated: false });
          }
        } catch (e: any) {
          totalErrors++;
          report.push({ subId: sub.id, status: 'error', updated: false, error: e.message });
        }
      }
    }
    res.json({ ok: true, updated: totalUpdated, errors: totalErrors, total: subs.length, report });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

// --- Hysteria2 Management ---

router.get('/hysteria/status', adminOnly, async (_req, res) => {
  try {
    const { data: pw } = await supabase.from('settings').select('value').eq('key', 'HYSTERIA_PASSWORD').maybeSingle();
    const password = pw?.value || '';
    const serverIp = process.env.PUBLIC_HOST
      || process.env.PUBLIC_URL?.replace(/https?:\/\//, '').split(':')[0]
      || '89.125.17.44';

    let status = 'unknown';
    let uptime = '';
    try {
      // Проверяем через nsenter на хосте (Docker socket доступен)
      const out = execSync('docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i systemctl is-active hysteria2 2>/dev/null || echo stopped', { timeout: 15000 }).toString().trim();
      status = out === 'active' ? 'active' : 'stopped';
      if (status === 'active') {
        const uptimeOut = execSync('docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i systemctl show hysteria2 --property=ActiveEnterTimestamp 2>/dev/null | cut -d= -f2 || echo ""', { timeout: 15000 }).toString().trim();
        uptime = uptimeOut || 'running';
      }
    } catch (e) {
      status = 'unknown';
    }

    const link = password ? `hysteria2://${password}@${serverIp}:443?insecure=1#izinet-hysteria` : '';

    res.json({
      ok: true,
      status,
      uptime,
      password: password ? '***' + password.slice(-6) : '',
      hasPassword: !!password,
      link,
      serverIp,
      port: 443,
      protocol: 'udp'
    });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/hysteria/password', adminOnly, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || password.length < 8) {
      return res.status(400).json({ ok: false, error: 'Пароль должен быть не менее 8 символов' });
    }
    const { error } = await supabase.from('settings').upsert({ key: 'HYSTERIA_PASSWORD', value: password }, { onConflict: 'key' });
    if (error) throw error;
    res.json({ ok: true, message: 'Пароль обновлен. Перезапустите hysteria2 на сервере.' });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/hysteria/restart', adminOnly, async (_req, res) => {
  try {
    // Перезапуск через nsenter на хосте (Docker socket доступен)
    execSync('docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i systemctl restart hysteria2', { timeout: 30000 });
    res.json({ ok: true, message: 'Hysteria2 перезапущен' });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/hysteria/regenerate-link', adminOnly, async (_req, res) => {
  try {
    const { data: pw } = await supabase.from('settings').select('value').eq('key', 'HYSTERIA_PASSWORD').maybeSingle();
    if (!pw?.value) return res.status(400).json({ ok: false, error: 'Hysteria2 не настроен. Сначала задайте пароль.' });
    const serverIp = process.env.PUBLIC_HOST
      || process.env.PUBLIC_URL?.replace(/https?:\/\//, '').split(':')[0]
      || '89.125.17.44';
    const link = `hysteria2://${pw.value}@${serverIp}:443?insecure=1#izinet-hysteria`;
    res.json({ ok: true, link });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

// --- AmneziaWG (Обфусцированный WireGuard против DPI) ---

router.get('/awg/status', adminOnly, async (_req, res) => {
  try {
    const status = AwgService.fullStatus();
    const server = await AwgService.readServerAsync();
    const endpoint = await AwgService.endpointHost();

    res.json({
      ok: true,
      available: status.available,
      message: status.message,
      port: status.port || server.port || 51820,
      subnet: status.subnet || server.subnet || '10.88.0',
      interface: server.interface || 'awg0',
      serverPublicKey: server.public_key,
      endpoint,
      obfuscation: {
        jc: server.jc || 4,
        jmin: server.jmin || 50,
        jmax: server.jmax || 1000,
        s1: server.s1 || 64,
        s2: server.s2 || 128,
        h1: server.h1 || 1,
        h2: server.h2 || 2,
        h3: server.h3 || 3,
        h4: server.h4 || 4
      },
      peersCount: status.peers?.length || 0,
      peers: status.peers || []
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/awg/restart', adminOnly, async (_req, res) => {
  try {
    const iface = process.env.AWG_IFACE || 'awg0';
    try {
      execSync(`docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i systemctl restart awg-quick@${iface} 2>/dev/null || docker restart izinet-awg`, { timeout: 30000 });
    } catch (cmdErr: any) {
      console.warn(`[AWG] Restart notice: ${cmdErr.message}`);
    }
    res.json({ ok: true, message: 'Служба AmneziaWG перезапущена' });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/awg/sync-all', adminOnly, async (_req, res) => {
  try {
    const { data: subs, error } = await supabase.from('subscriptions').select('*').in('status', ['active', 'limited', 'trial']);
    if (error) throw error;

    let syncedCount = 0;
    const results: any[] = [];

    for (const sub of (subs || [])) {
      try {
        const { data: user } = await supabase.from('users').select('email').eq('id', sub.user_id).maybeSingle();
        const userIdentifier = user?.email || sub.user_id || sub.id;
        const awgData = await AwgService.getOrCreatePeerForUser(userIdentifier, `izinet_${sub.id.slice(0, 6)}`);
        if (awgData) {
          syncedCount++;
          results.push({ subId: sub.id, user: userIdentifier, address: awgData.peer.address, ok: true });
        }
      } catch (subErr: any) {
        results.push({ subId: sub.id, ok: false, error: subErr.message });
      }
    }

    res.json({
      ok: true,
      message: `AmneziaWG успешно синхронизирован для ${syncedCount} подписок`,
      syncedCount,
      total: subs?.length || 0,
      results
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- 3x-ui Panel Version & 1-Click Update ---

interface GitHubReleaseCache {
  tag: string;
  name: string;
  publishedAt: string;
  htmlUrl: string;
  body: string;
  cachedAt: number;
}
let panelReleaseCache: GitHubReleaseCache | null = null;

function extractCleanSemver(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  // Очистка от ANSI кодов терминала
  const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\[[0-9;]*m/g, '').trim();
  // Исключаем текст справки, сообщений bash и ОС
  if (/usages|subcommands|OS release|alpine|control menu|error|cannot|unknown/i.test(clean)) {
    return null;
  }
  // Проверяем построчно
  const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^v?(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.]+)?)$/i);
    if (m && m[1]) {
      return m[1].startsWith('v') ? m[1] : `v${m[1]}`;
    }
  }
  // Ищем тег вида v3.8.5
  const m2 = clean.match(/\b(v[1-9]\d*\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.]+)?)\b/);
  if (m2 && m2[1]) return m2[1];

  const m3 = clean.match(/\b([1-9]\d*\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.]+)?)\b/);
  if (m3 && m3[1]) return `v${m3[1]}`;

  return null;
}

function isNewerSemver(latest: string, current: string): boolean {
  if (!latest || !current) return false;
  const clean = (v: string) => {
    const m = v.match(/\b(\d+\.\d+(?:\.\d+)?)\b/);
    return m ? m[1] : '';
  };
  const lStr = clean(latest);
  const cStr = clean(current);
  if (!lStr || !cStr) return false;
  if (lStr === cStr) return false;

  const lParts = lStr.split('.').map(n => parseInt(n, 10) || 0);
  const cParts = cStr.split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(lParts.length, cParts.length);

  for (let i = 0; i < len; i++) {
    const l = lParts[i] || 0;
    const c = cParts[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

router.get('/panel/version', adminOnly, async (_req, res) => {
  try {
    let currentVersion = 'v3.8.5';
    let xrayVersion = '';
    let containerStatus = 'running';
    let imageCreated = '';
    const isDocker = process.env.IS_DOCKER === 'true';

    // 1. Безопасное определение версии установленной панели 3x-ui
    let detectedVersion: string | null = null;

    // А. Из OCI метки образа (org.opencontainers.image.version)
    try {
      const imgVer = execSync('docker inspect -f \'{{index .Config.Labels "org.opencontainers.image.version"}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
      detectedVersion = extractCleanSemver(imgVer);
    } catch {}

    // Б. Из имени референса OCI (org.opencontainers.image.ref.name)
    if (!detectedVersion) {
      try {
        const refName = execSync('docker inspect -f \'{{index .Config.Labels "org.opencontainers.image.ref.name"}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
        detectedVersion = extractCleanSemver(refName);
      } catch {}
    }

    // В. Из всех лейблов контейнера
    if (!detectedVersion) {
      try {
        const allLabels = execSync('docker inspect -f \'{{range $k, $v := .Config.Labels}}{{$k}}={{$v}} {{end}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
        detectedVersion = extractCleanSemver(allLabels);
      } catch {}
    }

    // Г. Из названия / тега образа
    if (!detectedVersion) {
      try {
        const imgName = execSync('docker inspect -f \'{{.Config.Image}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
        detectedVersion = extractCleanSemver(imgName);
      } catch {}
    }

    // Д. Проверка файла версии в контейнере
    if (!detectedVersion) {
      try {
        const fileVer = execSync('docker exec x3-ui sh -c "cat /app/version 2>/dev/null || cat /etc/x-ui/version 2>/dev/null" 2>/dev/null', { timeout: 4000 }).toString().trim();
        detectedVersion = extractCleanSemver(fileVer);
      } catch {}
    }

    // Проверка соответствия запущенного контейнера свежескачанному образу
    let isSameAsLatestPull = false;
    try {
      const runningImg = execSync('docker inspect -f \'{{.Image}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
      const latestImg = execSync('docker inspect -f \'{{.Id}}\' ghcr.io/mhsanaei/3x-ui:latest 2>/dev/null', { timeout: 4000 }).toString().trim();
      if (runningImg && latestImg && runningImg === latestImg) {
        isSameAsLatestPull = true;
      }
    } catch {}

    try {
      const xOut = execSync('docker exec x3-ui /app/bin/xray-linux-amd64 version 2>/dev/null', { timeout: 6000 }).toString().trim();
      if (xOut) xrayVersion = xOut.split('\n')[0].replace(/\([^\)]+\)/g, '').trim();
    } catch {}

    try {
      const statusOut = execSync('docker inspect -f \'{{.State.Status}}\' x3-ui 2>/dev/null', { timeout: 5000 }).toString().trim();
      if (statusOut) containerStatus = statusOut;
      const createdOut = execSync('docker inspect -f \'{{.Created}}\' x3-ui 2>/dev/null', { timeout: 5000 }).toString().trim();
      if (createdOut) imageCreated = createdOut;
    } catch {}

    // 2. Получение информации об актуальном релизе на GitHub (с 15-мин кэшем)
    const now = Date.now();
    if (!panelReleaseCache || now - panelReleaseCache.cachedAt > 15 * 60 * 1000) {
      try {
        const ghRes = await axios.get('https://api.github.com/repos/MHSanaei/3x-ui/releases/latest', {
          headers: { 'User-Agent': 'izinet-app' },
          timeout: 8000
        });
        if (ghRes.data?.tag_name) {
          panelReleaseCache = {
            tag: ghRes.data.tag_name,
            name: ghRes.data.name || ghRes.data.tag_name,
            publishedAt: ghRes.data.published_at || '',
            htmlUrl: ghRes.data.html_url || 'https://github.com/MHSanaei/3x-ui/releases',
            body: ghRes.data.body || '',
            cachedAt: now
          };
        }
      } catch (ghErr: any) {
        console.warn('⚠️ [Admin] Could not fetch latest 3x-ui release from GitHub:', ghErr.message);
      }
    }

    const latestTag = panelReleaseCache?.tag || 'v3.8.5';

    if (detectedVersion) {
      currentVersion = detectedVersion;
    } else if (isSameAsLatestPull) {
      currentVersion = latestTag;
    } else {
      currentVersion = 'v3.8.5';
    }

    const updateAvailable = !isSameAsLatestPull && isNewerSemver(latestTag, currentVersion);

    res.json({
      ok: true,
      currentVersion,
      xrayVersion: xrayVersion || 'Xray-core',
      containerStatus: isDocker ? containerStatus : 'active',
      imageCreated,
      latestVersion: latestTag,
      latestReleaseName: panelReleaseCache?.name || latestTag,
      latestReleaseUrl: panelReleaseCache?.htmlUrl || 'https://github.com/MHSanaei/3x-ui/releases',
      publishedAt: panelReleaseCache?.publishedAt || null,
      updateAvailable,
      isDocker
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/panel/update', adminOnly, async (_req, res) => {
  const logs: string[] = [];
  const log = (msg: string) => {
    console.log(`[Panel Update] ${msg}`);
    logs.push(`[${new Date().toLocaleTimeString('ru-RU')}] ${msg}`);
  };

  try {
    log('Старт процедуры безопасного обновления 3x-ui...');

    // 1. Бэкап SQLite базы x-ui.db
    let backupFile = '';
    try {
      const backupDir = path.resolve(process.cwd(), 'backups');
      if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      backupFile = `x-ui.db.bak_${ts}`;
      
      const potentialDbPaths = [
        path.resolve(process.cwd(), 'xui-db/x-ui.db'),
        '/etc/x-ui/x-ui.db'
      ];
      for (const p of potentialDbPaths) {
        if (fs.existsSync(p)) {
          fs.copyFileSync(p, path.join(backupDir, backupFile));
          log(`✅ Резервная копия базы создана: ${backupFile}`);
          break;
        }
      }
    } catch (e: any) {
      log(`⚠️ Предупреждение бэкапа: ${e.message}`);
    }

    // 2. Выполнение скрипта обновления
    let updateOutput = '';
    const isDocker = process.env.IS_DOCKER === 'true';

    if (isDocker) {
      log('Запуск обновления через Docker на хосте (образ ghcr.io/mhsanaei/3x-ui:latest)...');
      try {
        const cmd = 'docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i bash -c "cd /opt/izinet && bash scripts/update_panel.sh"';
        updateOutput = execSync(cmd, { timeout: 180000 }).toString();
      } catch (hostErr: any) {
        log(`⚠️ Запуск через nsenter: ${hostErr.message}. Пробуем прямые docker команды...`);
        try {
          execSync('docker pull ghcr.io/mhsanaei/3x-ui:latest', { timeout: 120000 });
          execSync('docker restart x3-ui', { timeout: 30000 });
          updateOutput = 'Docker pull ghcr.io/mhsanaei/3x-ui:latest и перезапуск x3-ui выполнены.';
        } catch (subErr: any) {
          throw new Error(hostErr.message + ' | ' + subErr.message);
        }
      }
    } else {
      log('Локальное окружение разработки (симуляция обновления)...');
      updateOutput = '✅ Режим разработки: скрипт scripts/update_panel.sh подготовлен для продакшн сервера.';
    }

    const lines = updateOutput.split('\n').filter(l => l.trim().length > 0);
    lines.forEach(l => logs.push(l));

    // Сброс кэша версий
    panelReleaseCache = null;

    let newVersion = 'актуальная';
    try {
      const vOut = execSync('docker inspect -f \'{{index .Config.Labels "org.opencontainers.image.version"}}\' x3-ui 2>/dev/null', { timeout: 4000 }).toString().trim();
      const cVer = extractCleanSemver(vOut);
      if (cVer) newVersion = cVer;
    } catch {}

    log(`🎉 Обновление успешно завершено! Текущая версия: ${newVersion}`);

    res.json({
      ok: true,
      message: 'Панель 3x-ui успешно обновлена до актуальной версии',
      newVersion,
      backupFile,
      logs
    });
  } catch (err: any) {
    const errMsg = err.message || 'Ошибка обновления';
    log(`❌ Ошибка: ${errMsg}`);
    res.status(500).json({
      ok: false,
      error: errMsg,
      logs
    });
  }
});

// Полное обновление проекта из GitHub ветки main (git fetch + reset + update.sh)
router.post('/system/git-update', adminOnly, async (_req, res) => {
  try {
    const backupDir = path.resolve(process.cwd(), 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    
    const logPath = path.join(backupDir, 'git_update.log');
    const initialLog = `[${new Date().toLocaleTimeString('ru-RU')}] 🚀 Запуск процедуры: git fetch origin main && git reset --hard origin/main && bash update.sh\n[${new Date().toLocaleTimeString('ru-RU')}] ⏳ Инициализация процесса обновления в фоне...\n`;
    fs.writeFileSync(logPath, initialLog, 'utf8');

    const isDocker = process.env.IS_DOCKER === 'true' || process.env.NODE_ENV === 'production';

    if (isDocker) {
      // systemd-run: процесс живёт отдельным юнитом хоста и не умирает вместе с временным docker-контейнером nsenter
      const hostCmd = `systemd-run --unit=izinet-update-${Date.now()} --collect --working-directory=/opt/izinet /bin/bash /opt/izinet/scripts/update_status.sh`;
      const containerCmd = `docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i bash -c "${hostCmd}"`;
      try {
        exec(containerCmd);
      } catch (e: any) {
        console.warn('[Git Update] nsenter launch warning:', e.message);
        exec(`nohup bash /opt/izinet/scripts/git_update.sh > ${logPath} 2>&1 &`);
      }
    } else {
      exec(`nohup bash scripts/git_update.sh > ${logPath} 2>&1 &`);
    }

    res.json({
      ok: true,
      message: 'Обновление из GitHub запущено в фоновом режиме на сервере',
      logPath
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/system/git-update/status', adminOnly, async (_req, res) => {
  try {
    const dirs = [path.resolve(process.cwd(), 'backups'), '/opt/izinet/backups'];
    let status: any = { state: 'idle', step: '', message: 'Обновление ещё не запускалось', commit: '', updatedAt: '' };
    let logLines: string[] = [];
    for (const d of dirs) {
      const sp = path.join(d, 'update-status.json');
      if (fs.existsSync(sp)) { try { status = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch {} }
      const lp = path.join(d, 'git_update.log');
      if (fs.existsSync(lp)) { logLines = fs.readFileSync(lp, 'utf8').split('\n').filter(l => l.trim()).slice(-60); }
      if (fs.existsSync(sp) || fs.existsSync(lp)) break;
    }
    res.json({
      ok: true,
      state: status.state,            // idle | running | done | failed
      step: status.step,
      message: status.message,        // человекочитаемый текст текущего шага или итога
      commit: status.commit,
      updatedAt: status.updatedAt,
      running: status.state === 'running',
      completed: status.state === 'done',
      error: status.state === 'failed',
      logs: logLines,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, state: 'failed', message: err.message, logs: [] });
  }
});


// ADMIN-OPT-001: Оптимизация инбаундов и транспортов (gRPC, XHTTP, Reality) по API
router.post('/maintenance/optimize-transports', adminOnly, async (_req, res) => {
  try {
    const { data: servers } = await supabase.from('vpn_servers').select('*').eq('is_active', true);
    const results = [];
    for (const server of (servers || [])) {
      try {
        const { instance } = await getXuiForServer(server.id);
        const opt = await instance.optimizeTransports();
        results.push({ server: server.name, ...opt });
      } catch (e) {
        results.push({ server: server.name, error: e.message });
      }
    }
    // Автоматическое лечение подписок со status = 'trial' -> status = 'active', plan_type = 'trial'
    await supabase.from('subscriptions').update({ status: 'active', plan_type: 'trial' }).eq('status', 'trial');
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;

