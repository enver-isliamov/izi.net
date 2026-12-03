import React, { useState } from 'react';
import axios from 'axios';
import { toast } from 'sonner';
import { useAuth } from '@/contexts/AuthContext';

export function RelayProvisionSection() {
  const { session } = useAuth();
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    ip: '104.143.201.3',
    sshPort: 22,
    username: 'root',
    password: '',
    listenPort: 10443,
    sni: 'dl.google.com',
  });
  const [result, setResult] = useState<any>(null);

  const set = (k: keyof typeof form, v: string) =>
    setForm(f => ({ ...f, [k]: k === 'sshPort' || k === 'listenPort' ? Number(v) : v }));

  const submit = async () => {
    if (!form.ip || !form.password) {
      toast.error('Укажите IP и пароль');
      return;
    }
    if (!confirm('Relay получит новые ключи Reality. Старые клиентские профили перестанут работать до обновления подписки. Продолжить?')) return;
    setBusy(true);
    setResult(null);
    try {
      const { data } = await axios.post('/api/admin/relay/provision', form, {
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      setResult(data);
      toast.success('Relay настроен');
    } catch (e: any) {
      const msg = e?.response?.data?.error || e.message;
      toast.error(`Ошибка: ${msg}`);
      setResult({ success: false, error: msg });
    } finally {
      setForm(f => ({ ...f, password: '' }));
      setBusy(false);
    }
  };

  const input = 'w-full rounded-md bg-black/30 border border-white/10 px-3 py-2 text-sm text-white';

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
      <div>
        <h3 className="text-base font-semibold text-white">Relay (каскад): настройка по SSH</h3>
        <p className="text-xs text-zinc-400">
          Введите данные сервера relay. Пароль используется только для этой настройки и нигде не сохраняется.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="text-xs text-zinc-400">IP сервера
          <input className={input} value={form.ip} onChange={e => set('ip', e.target.value)} />
        </label>
        <label className="text-xs text-zinc-400">SSH-порт
          <input className={input} type="number" value={form.sshPort} onChange={e => set('sshPort', e.target.value)} />
        </label>
        <label className="text-xs text-zinc-400">Логин
          <input className={input} value={form.username} onChange={e => set('username', e.target.value)} />
        </label>
        <label className="text-xs text-zinc-400">Пароль
          <input className={input} type="password" value={form.password} onChange={e => set('password', e.target.value)} autoComplete="off" />
        </label>
        <label className="text-xs text-zinc-400">Локальный порт inbound (за haproxy)
          <input className={input} type="number" value={form.listenPort} onChange={e => set('listenPort', e.target.value)} />
        </label>
        <label className="text-xs text-zinc-400">SNI (маскировка)
          <input className={input} value={form.sni} onChange={e => set('sni', e.target.value)} />
        </label>
      </div>

      <button
        onClick={submit}
        disabled={busy}
        className="rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white"
      >
        {busy ? 'Настраиваю relay…' : 'Настроить relay'}
      </button>

      {result && (
        <pre className="text-xs whitespace-pre-wrap rounded-md bg-black/40 p-3 text-zinc-200">
          {JSON.stringify(result, null, 2)}
        </pre>
      )}
    </div>
  );
}