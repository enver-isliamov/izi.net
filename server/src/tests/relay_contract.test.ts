import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('relay UI: exit-параметры не захардкожены и читаются из 3x-ui', () => {
  const ui = read('src/components/admin/RelayProvisionSection.tsx');
  assert.ok(ui.includes('/api/admin/relay/exit-inbound'), 'UI не читает exit inbound через API');
  assert.ok(ui.includes('useTunnel'), 'UI не поддерживает режим SSH-туннеля');
  assert.ok(!ui.includes('7e5e680d-c3fa-48d9-8e4e-1f2514ed3fb2'), 'в UI остался захардкоженный UUID exit');
  assert.ok(!ui.includes('Vd15GFt7w5wg0xESWVNO6rxlJqj8nKPGx_FGvC1yDAM'), 'в UI остался захардкоженный publicKey exit');
  assert.ok(!ui.includes('5cb64dcd6d60c1'), 'в UI остался захардкоженный shortId exit');
});

test('admin: есть endpoint exit-inbound и preflight EXIT_INBOUND_MISMATCH', () => {
  const admin = read('server/src/routes/admin.ts');
  assert.ok(admin.includes("router.get('/relay/exit-inbound'"), 'нет endpoint /relay/exit-inbound');
  assert.ok(admin.includes('readExitInbound'), 'нет функции readExitInbound');
  assert.ok(admin.includes('EXIT_INBOUND_MISMATCH'), 'нет preflight-сверки exit inbound');
  assert.ok(admin.includes('EXIT_HEADER_HTTP'), 'нет проверки Reality+Vision header.type');
  assert.ok(admin.includes('validateUpstream'), 'provision не валидирует upstream');
});

test('relay service: стабильные ключи, keysSource, probeDetails и rollback', () => {
  const relay = read('server/src/services/relay.service.ts');
  assert.ok(relay.includes('deriveX25519PublicKey'), 'publicKey не выводится из privateKey');
  assert.ok(relay.includes('RELAY_CONFIG_UNREADABLE'), 'нет отказа от тихой ротации ключей');
  assert.ok(relay.includes('keysSource'), 'нет keysSource в результате');
  assert.ok(relay.includes('probeDetails'), 'нет диагностики probe');
  assert.ok(relay.includes('forceRotate'), 'нет явной ротации ключей');
  assert.ok(relay.includes('classifyProbeError'), 'probe не классифицирует ошибку');
});

test('subscription: SNI не переписывается, relay-линк только при healthy cascade', () => {
  const config = read('server/src/routes/config.ts');
  assert.ok(!config.includes("'$1dl.google.com'"), 'подписка всё ещё переписывает SNI на dl.google.com');
  assert.ok(!config.includes("'$1www.microsoft.com'"), 'подписка всё ещё генерирует microsoft SNI');
  assert.ok(!config.includes("'$1www.samsung.com'"), 'подписка всё ещё генерирует samsung SNI');
  assert.ok(!config.includes("'$1docs.yandex.ru'"), 'подписка всё ещё генерирует yandex SNI');
  assert.ok(config.includes('isRelayLinkUsable'), 'relay-линк не проверяется на cascade health');
  assert.ok(config.includes("profile-update-interval', '2'"), 'интервал обновления подписки не 2 часа');
  assert.ok(config.includes('relayLinks.length > 0'), 'подписка не проверяет наличие каскадных линков');
  assert.ok(config.includes('? [...relayLinks]'), 'подписка не отдаёт только каскадные линки');
});

test('sync relay: flock, обязательный relay_shared и abort без настроек', () => {
  const sync = read('scripts/sync_relay_clients.py');
  assert.ok(sync.includes('fcntl.flock'), 'нет блокировки sync');
  assert.ok(sync.includes('relay_shared'), 'нет обязательного relay_shared');
  assert.ok(sync.includes('RELAY_SETTINGS_KEY'), 'ключ настроек не вынесен в env');
  assert.ok(sync.includes("'RELAY_CASCADE'"), 'sync не использует реальный ключ RELAY_CASCADE');
  assert.ok(sync.includes('sync.relay.abort'), 'нет abort при отсутствии настроек');
});

test('deploy: systemd timer и install-скрипт relay sync на месте', () => {
  for (const file of [
    'deploy/relay-sync/izinet-relay-sync.service',
    'deploy/relay-sync/izinet-relay-sync.timer',
    'deploy/relay-sync/izinet-alert@.service',
    'deploy/relay-sync/install.sh',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), `нет ${file}`);
  }
  const service = read('deploy/relay-sync/izinet-relay-sync.service');
  assert.ok(service.includes('sync_relay_clients.py'), 'service не запускает sync');
  assert.ok(!service.includes('/usr/bin/flock'), 'service не должен дублировать flock (Python уже блокирует)');
  const update = read('update.sh');
  assert.ok(update.includes('deploy/relay-sync/install.sh'), 'update.sh не устанавливает timer');
  assert.ok(update.includes('deploy/relay-tunnel/install.sh'), 'update.sh не устанавливает SSH-туннель');
  assert.ok(update.includes('fix_exit_2443_header.py'), 'update.sh не нормализует header 2443');
});

test('settings key: реальный RELAY_CASCADE, а не редактированный ***', () => {
  const relay = read('server/src/utils/relay.ts');
  assert.ok(relay.includes("'RELAY_CASCADE'"), 'utils/relay.ts не использует RELAY_CASCADE');
  assert.ok(!relay.includes("const KEY = '***'"), 'utils/relay.ts всё ещё использует key=***');
});

test('deploy: SSH-туннель exit -> relay на месте', () => {
  for (const file of [
    'deploy/relay-tunnel/izinet-relay-tunnel.service',
    'deploy/relay-tunnel/install.sh',
    'deploy/relay-tunnel/readme.md',
    'scripts/fix_exit_2443_header.py',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), `нет ${file}`);
  }
  const service = read('deploy/relay-tunnel/izinet-relay-tunnel.service');
  assert.ok(service.includes('127.0.0.1:2443:127.0.0.1:2443'), 'tunnel service неверный');
  assert.ok(service.includes('Restart=always'), 'tunnel service без Restart=always');
  assert.ok(service.includes('ConnectTimeout=15'), 'tunnel service без ConnectTimeout=15');
  assert.ok(service.includes('BatchMode=yes'), 'tunnel service без BatchMode=yes');
});

test('relay cf-ws script: валидация, без хардкода боевых значений, автооткат и fail-closed baseline', () => {
  const file = 'scripts/apply_relay_cf_cascade.py';
  assert.ok(fs.existsSync(path.join(root, file)), `нет ${file}`);
  const script = read(file);
  assert.ok(script.includes('xray run -test'), 'нет xray run -test перед применением');
  assert.ok(script.includes('DEFAULT_HOST = ""'), 'DEFAULT_HOST не должен быть захардкожен в публичном репо');
  assert.ok(script.includes('DEFAULT_UUID = ""'), 'DEFAULT_UUID не должен быть захардкожен в публичном репо');
  assert.ok(script.includes('CASCADE_ENV_FILE'), 'нет поддержки CASCADE_ENV_FILE');
  assert.ok(script.includes('extract_ws_tls_defaults'), 'нет наследования живого ws+tls cascade-exit');
  assert.ok(script.includes('/izinet-ws'), 'нет пути /izinet-ws');
  assert.ok(script.includes('shutil.copy2(backup_path, config_path)'), 'нет отката из бэкапа');
  assert.ok(!script.includes('subprocess.run(["systemctl", "restart", "xray"], check=True)'), 'systemctl restart не должен падать по check=True до rollback()');
  assert.ok(script.includes('direct relay IP baseline unavailable'), 'нет fail-closed отказа при недоступном direct_ip');
  assert.ok(script.includes('fingerprint: str = "firefox"'), 'дефолтный fingerprint должен быть firefox (Антипаттерн №14)');
  assert.ok(script.includes('min_probe_bytes'), 'нет проверки объёма ≥64KB против 16КБ-лимита ТСПУ');
});

test('adminTests, update.sh и sync_relay_clients.py: CASCADE_CDN_CONFIG, каскад-хук и BatchMode=yes', () => {
  const adminTests = read('server/src/routes/adminTests.ts');
  assert.ok(adminTests.includes('Каскад и Relay'), 'нет группы «Каскад и Relay» в adminTests.ts');
  assert.ok(adminTests.includes('cascade-ws-gcore'), 'нет проверки Gcore CDN WS-шлюза cascade-ws-gcore в adminTests.ts');
  assert.ok(adminTests.includes('CASCADE_CDN_CONFIG'), 'adminTests.ts должен читать CASCADE_CDN_CONFIG из Supabase');
  assert.ok(adminTests.includes('probeWsUpgrade'), 'нет проверки CDN WS upgrade в adminTests.ts');
  assert.ok(adminTests.includes('probeSshBanner'), 'нет проверки SSH-баннера Exit→Relay в adminTests.ts');
  assert.ok(adminTests.includes('checkExitCascadeInboundForExit'), 'проверка exit inbound :2443 должна быть привязана к настроенному exit-серверу');
  const update = read('update.sh');
  assert.ok(update.includes('BatchMode=yes'), 'в update.sh нет -o BatchMode=yes для SSH на relay');
  assert.ok(update.includes('apply_relay_cf_cascade.py'), 'update.sh не запускает apply_relay_cf_cascade.py на relay');
  assert.ok(update.includes('RESOLVED_RELAY_HOST'), 'update.sh должен резолвить RELAY_HOST динамически');
  const sync = read('scripts/sync_relay_clients.py');
  assert.ok(sync.includes("'BatchMode=yes'"), 'в sync_relay_clients.py нет BatchMode=yes для SSH на relay');
  assert.ok(!sync.includes('DEFAULT_RELAY_HOST'), 'sync_relay_clients.py не должен хардкодить IP relay');
});

test('public repo hygiene: нет боевых UUID, VM ID, CDN CNAME и алиасов обхода в каскадных файлах и доках', () => {
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
  for (const file of [
    'scripts/apply_relay_cf_cascade.py',
    'deploy/ws-fallback/config.json',
    'server/src/routes/config.ts',
  ]) {
    assert.ok(!uuidRe.test(read(file)), `в ${file} найден захардкоженный UUID`);
  }

  const forbiddenRes = [
    /gcorecdn\.com/i,
    /\bVM-\d{5,}\b/,
    /\bcdn\.izinet\.online\b/i,
  ];
  for (const file of [
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    'docs/WORKING-CASCADE.md',
    'docs/ANTI_PATTERNS.md',
    'scripts/apply_relay_cf_cascade.py',
    'scripts/sync_relay_clients.py',
    'scripts/inbound_healthcheck.sh',
    'server/src/routes/adminTests.ts',
    'src/pages/Admin/Maintenance.tsx',
    'update.sh',
    'deploy/relay-tunnel/izinet-relay-tunnel.service',
    'deploy/relay-tunnel/install.sh',
  ]) {
    const content = read(file);
    for (const re of forbiddenRes) {
      assert.ok(!re.test(content), `в ${file} найдено запрещённое значение (${re})`);
    }
  }
});

test('geo-routing: RU direct на relay и hook в update.sh', () => {
  const script = read('scripts/apply_relay_geo_routing.py');
  assert.ok(script.includes('geosite:category-ru'), 'нет geosite:category-ru');
  assert.ok(script.includes('geoip:ru'), 'нет geoip:ru');
  assert.ok(script.includes('77.88.8.8'), 'нет российского DNS');
  assert.ok(script.includes('cascade-exit'), 'нет cascade catch-all');
  const update = read('update.sh');
  assert.ok(update.includes('apply_relay_geo_routing.py'), 'update.sh не применяет geo-routing');
});

test('admin/bot Hysteria: реальный хост и порт 443, без старого IP/24433', () => {
  const admin = read('server/src/routes/admin.ts');
  assert.ok(!admin.includes('194.50.94.28'), 'admin.ts содержит старый IP Hysteria');
  assert.ok(admin.includes("process.env.PUBLIC_HOST"), 'admin.ts не использует PUBLIC_HOST');
  const bot = read('server/src/services/bot.service.ts');
  assert.ok(!bot.includes(':24433'), 'bot.service.ts всё ещё использует порт 24433');
  assert.ok(bot.includes("'HYSTERIA_PASSWORD'"), 'bot.service.ts не читает HYSTERIA_PASSWORD');
});
