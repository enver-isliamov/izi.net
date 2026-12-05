import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { toast } from 'sonner';
import { useAuth } from '@/contexts/AuthContext';

type ExitForm = {
  host: string;
  port: number;
  uuid: string;
  publicKey: string;
  shortId: string;
  sni: string;
  flow: string;
};

const EMPTY_EXIT: ExitForm = {
  host: '',
  port: 2443,
  uuid: '',
  publicKey: '',
  shortId: '',
  sni: '',
  flow: 'xtls-rprx-vision',
};

export function RelayProvisionSection() {
  const { session } = useAuth();
  const [busy, setBusy] = useState(false);
  const [loadingExit, setLoadingExit] = useState(false);
  const [servers, setServers] = useState<any[]>([]);
  const [exitServerId, setExitServerId] = useState('');
  const [exitInboundId, setExitInboundId] = useState('41');
  const [exitInfo, setExitInfo] = useState<any>(null);
  const [forceRotate, setForceRotate] = useState(false);
  const [useTunnel, setUseTunnel] = useState(true);
  const [form, setForm] = useState({
    ip: '104.143.201.3',
    sshPort: 22,
    username: 'root',
    password: '',
    listenPort: 10443,
    sni: 'dl.google.com',
  });
  const [result, setResult] = useState<any>(null);
  const [cascade, setCascade] = useState(true);
  const [exit, setExit] = useState<ExitForm>(EMPTY_EXIT);

  const authHeaders = { Authorization: `Bearer ${session?.access_token}` };

  useEffect(() => {
    axios.get('/api/admin/servers', { headers: authHeaders })
      .then(({ data }) => {
        const list = Array.isArray(data) ? data : [];
        setServers(list);
        const preferred = list.find((s: any) => /amsterdam|exit|nl/i.test(String(s.name || ''))) || list[0];
        if (preferred) setExitServerId(String(preferred.id));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.access_token]);

  const set = (k: keyof typeof form, v: string) =>
    setForm(f => ({ ...f, [k]: k === 'sshPort' || k === 'listenPort' ? Number(v) : v }));

  const setExitField = (k: keyof ExitForm, v: string) =>
    setExit(e => ({ ...e, [k]: k === 'port' ? Number(v) : v }));

  const loadExit = async () => {
    if (!exitServerId) {
      toast.error('Выберите exit-сервер');
      return;
    }
    setLoadingExit(true);
    setExitInfo(null);
    try {
      const { data } = await axios.get('/api/admin/relay/exit-inbound', {
        params: { serverId: exitServerId, inboundId: exitInboundId || undefined },
        headers: authHeaders,
      });
      setExit({
        host: useTunnel ? (data.tunnelHost || '127.0.0.1') : (data.host || ''),
        port: useTunnel ? (Number(data.tunnelPort) || 2443) : (Number(data.port) || 2443),
        uuid: data.uuid || '',
        publicKey: data.publicKey || '',
        shortId: data.shortId || '',
        sni: data.sni || '',
        flow: data.flow || 'none',
      });
      setExitInfo(data);
      if (Array.isArray(data.warnings) && data.warnings.length) {
        toast.warning(data.warnings.join('; '));
      } else {
        toast.success('Параметры exit загружены из 3x-ui');
      }
    } catch (e: any) {
      const msg = e?.response?.data?.error || e.message;
      toast.error(`Не удалось прочитать exit: ${msg}`);
    } finally {
      setLoadingExit(false);
    }
  };

  const submit = async () => {
    if (!form.ip || !form.password) {
      toast.error('Укажите IP и пароль relay');
      return;
    }
    if (cascade && (!exit.host || !exit.port || !exit.uuid || !exit.publicKey || !exit.shortId || !exit.sni)) {
      toast.error('Заполните host/port/uuid/publicKey/shortId/sni exit-инбаунда');
      return;
    }
    const warning = forceRotate
      ? 'Принудительная ротация ключей relay. Все старые клиентские профили перестанут работать до обновления подписки. Продолжить?'
      : 'Relay сохранит текущие ключи, если конфиг читается. При ошибке чтения настройка будет остановлена без ротации. Продолжить?';
    if (!confirm(warning)) return;

    setBusy(true);
    setResult(null);
    try {
      const body = cascade
        ? {
            ...form,
            upstream: { ...exit, tunnel: useTunnel },
            exitServerId,
            exitInboundId: exitInboundId ? Number(exitInboundId) : undefined,
            forceRotate,
          }
        : { ...form, upstream: null, forceRotate };
      const { data } = await axios.post('/api/admin/relay/provision', body, { headers: authHeaders });
      setResult(data);
      if (data.cascade) toast.success('Каскад работает: relay → exit');
      else toast.warning('Relay настроен, но каскад не работает — включён direct-режим');
    } catch (e: any) {
      const msg = e?.response?.data?.error || e.message;
      const details = e?.response?.data?.details;
      toast.error(`Ошибка: ${msg}`);
      setResult({ success: false, error: msg, details });
    } finally {
      setForm(f => ({ ...f, password: '' }));
      setBusy(false);
    }
  };

  const input = 'w-full rounded-md bg-black/30 border border-white/10 px-3 py-2 text-sm text-white';
  const label = 'text-xs text-zinc-400';

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
      <div>
        <h3 className="text-base font-semibold text-white">Relay (каскад): настройка по SSH</h3>
        <p className="text-xs text-zinc-400">
          Параметры exit читаются из 3x-ui, а не хранятся в коде. Пароль relay используется только для этой настройки и нигде не сохраняется.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className={label}>IP сервера
          <input className={input} value={form.ip} onChange={e => set('ip', e.target.value)} />
        </label>
        <label className={label}>SSH-порт
          <input className={input} type="number" value={form.sshPort} onChange={e => set('sshPort', e.target.value)} />
        </label>
        <label className={label}>Логин
          <input className={input} value={form.username} onChange={e => set('username', e.target.value)} />
        </label>
        <label className={label}>Пароль
          <input className={input} type="password" value={form.password} onChange={e => set('password', e.target.value)} autoComplete="off" />
        </label>
        <label className={label}>Локальный порт inbound (за haproxy)
          <input className={input} type="number" value={form.listenPort} onChange={e => set('listenPort', e.target.value)} />
        </label>
        <label className={label}>SNI relay (маскировка)
          <input className={input} value={form.sni} onChange={e => set('sni', e.target.value)} />
        </label>
      </div>

      <label className="flex items-center gap-2 text-sm text-zinc-200">
        <input type="checkbox" checked={cascade} onChange={e => setCascade(e.target.checked)} />
        Через Амстердам (каскад на exit)
      </label>

      {cascade && (
        <div className="space-y-3 rounded-lg border border-white/10 p-3">
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input
              type="checkbox"
              checked={useTunnel}
              onChange={e => {
                const enabled = e.target.checked;
                setUseTunnel(enabled);
                setExit(prev => ({
                  ...prev,
                  host: enabled ? '127.0.0.1' : (exitInfo?.host || prev.host),
                  port: enabled ? 2443 : (Number(exitInfo?.port) || prev.port),
                }));
              }}
            />
            Exit за SSH-туннелем (127.0.0.1:2443)
          </label>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
            <label className={label}>Exit-сервер
              <select className={input} value={exitServerId} onChange={e => setExitServerId(e.target.value)}>
                <option value="">— выберите —</option>
                {servers.map((s: any) => (
                  <option key={s.id} value={s.id}>{s.name || s.ip || s.id}</option>
                ))}
              </select>
            </label>
            <label className={label}>Inbound ID (пусто = :2443)
              <input className={input} value={exitInboundId} onChange={e => setExitInboundId(e.target.value)} placeholder="41" />
            </label>
            <button
              type="button"
              onClick={loadExit}
              disabled={loadingExit}
              className="rounded-md border border-white/20 hover:border-white/40 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white"
            >
              {loadingExit ? 'Читаю exit…' : 'Заполнить из exit'}
            </button>
          </div>

          {exitInfo && (
            <div className="text-xs text-zinc-400 space-y-1">
              <div>
                Inbound: <span className="text-zinc-200">{exitInfo.inbound?.id} / :{exitInfo.inbound?.port}</span>
                {' · '}publicKey: <span className="text-zinc-200">{exitInfo.publicKeySource || '—'}</span>
                {' · '}header: <span className="text-zinc-200">{exitInfo.headerType || 'none'}</span>
              </div>
              {Array.isArray(exitInfo.warnings) && exitInfo.warnings.length > 0 && (
                <div className="text-amber-300">{exitInfo.warnings.join('; ')}</div>
              )}
              {exitInfo.headerType === 'http' && (
                <div className="text-amber-300">
                  Reality+Vision не работает с tcpSettings.header.type=http. На exit нужен header.type=none.
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className={label}>IP / host exit
              <input className={input} value={exit.host} onChange={e => setExitField('host', e.target.value)} />
            </label>
            <label className={label}>Порт exit
              <input className={input} type="number" value={exit.port} onChange={e => setExitField('port', e.target.value)} />
            </label>
            <label className={label}>UUID клиента relay-cascade
              <input className={input} value={exit.uuid} onChange={e => setExitField('uuid', e.target.value)} />
            </label>
            <label className={label}>publicKey exit
              <input className={input} value={exit.publicKey} onChange={e => setExitField('publicKey', e.target.value)} />
            </label>
            <label className={label}>shortId exit
              <input className={input} value={exit.shortId} onChange={e => setExitField('shortId', e.target.value)} />
            </label>
            <label className={label}>SNI exit
              <input className={input} value={exit.sni} onChange={e => setExitField('sni', e.target.value)} />
            </label>
            <label className={label}>flow клиента exit
              <select className={input} value={exit.flow} onChange={e => setExitField('flow', e.target.value)}>
                <option value="xtls-rprx-vision">xtls-rprx-vision</option>
                <option value="none">none (без flow)</option>
              </select>
            </label>
          </div>
        </div>
      )}

      <label className="flex items-center gap-2 text-sm text-zinc-300">
        <input type="checkbox" checked={forceRotate} onChange={e => setForceRotate(e.target.checked)} />
        Принудительно ротировать ключи relay (ломает старые профили)
      </label>

      <p className="text-xs text-zinc-400">
        Перед provision сервер сверит форму с фактическим inbound exit. Любое расхождение UUID/publicKey/shortId/SNI/flow остановит настройку с кодом EXIT_INBOUND_MISMATCH.
      </p>

      <button
        onClick={submit}
        disabled={busy}
        className="rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white"
      >
        {busy ? 'Настраиваю relay…' : 'Настроить relay'}
      </button>

      {result && (
        <div className="space-y-2">
          <div className={`text-sm font-semibold ${result.cascade ? 'text-emerald-300' : 'text-amber-300'}`}>
            {result.cascade ? 'Каскад работает' : 'Каскад не работает — relay в direct-режиме'}
          </div>
          {result.cascadeError && <div className="text-xs text-amber-300">{result.cascadeError}</div>}
          <pre className="text-xs whitespace-pre-wrap rounded-md bg-black/40 p-3 text-zinc-200">
            {JSON.stringify(result, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
