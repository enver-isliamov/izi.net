# Рабочая схема каскада izi.net

**Статус:** ✅ **Эталонная рабочая конфигурация (зафиксирована и подтверждена пользователем 27.12.2026, `RELAY-CASCADE-006` / `RELAY-CASCADE-007`)** через **Gcore CDN Anycast (`<CDN_ANYCAST_IP>:443`, `SNI/Host: <CDN_ALIAS>`, `/izinet-ws`, `fp=firefox`)**. Замеры с московского Relay `<RELAY_IP>`: `api.ipify.org` → `<EXIT_IP>`, `google` `90 КБ` за `0.42 с`, `youtube` `910 КБ` за `0.63 с` (`1.43 МБ/с`), `500 КБ` за `0.54 с`, 6× параллельных `64 КБ` за `0.68–0.81 с`, RU-direct (`ya.ru`) → `HTTP 302`.  
**Geo-routing:** включён 06.12.2026 11:19 MSK: RU → Москва, foreign → Амстердам.
**Multi-protocol:** TCP Reality, gRPC, XHTTP, WS идут через relay-каскад на `48390`; Hysteria2-сервер готов, но внешний UDP 443 не проходит.
**Эталонный клиент:** Xray 26.11.9 (Windows), официальный клиент; Hysteria 2.14.0 для Hysteria2; Hiddify с ручным выбором `MSK_AMS`.  
**Серверы:** relay `<RELAY_IP>` (Москва, `<RELAY_VM>`), exit `<EXIT_IP>` (Амстердам, `<EXIT_VM>`).  
**Состояние в Git:** дефолт Gcore Anycast вмержен в `main` через **PR #89** (`539dd10`); документальная фиксация эталона и антипаттернов — ветка `docs/freeze-working-cascade-and-antipatterns`.

## 1. Схема

```text
Hiddify / Xray
  │  VLESS Reality / gRPC / XHTTP / WS
  ▼
<RELAY_IP>:48390  (NAT → haproxy → 127.0.0.1:10443–10446)
  │
  ▼
relay xray inbounds (10443–10446)
  ├─ RU (geosite:category-ru, geoip:ru) → direct (Москва)
  └─ foreign → outbound cascade-exit (VLESS + WS + TLS, fp=firefox, без flow/allowInsecure)
        ▼
  <CDN_ANYCAST_IP>:443/izinet-ws  (Gcore CDN Anycast, SNI/Host: <CDN_ALIAS>)
        ▼
  exit <EXIT_IP>:443 → nginx :3443 → izinet-ws.service (127.0.0.1:8080)
        ▼
  <EXIT_IP> → интернет
```

> **Устаревшие upstream (заблокированы 27.12.2026):**
> - Reverse SSH-туннель `exit → relay 127.0.0.1:2443` и прямой TCP/UDP 443: полезная нагрузка между `<RELAY_IP>` и `<EXIT_IP>` дропается в обе стороны (`docs/ANTI_PATTERNS.md` №13).
> - Cloudflare WS (`izinet.online`) и клиентский пул Gcore (`<CDN_CUSTOMER_POOL_IP>`): попадают под 16КБ / 3.4КБ-лимит ТСПУ (`docs/ANTI_PATTERNS.md` №15).

Клиент видит **<EXIT_IP> (Амстердам)**, хотя подключается к московскому relay.

### 1.1. Зафиксированные параметры рабочей конфигурации (baseline 27.12.2026)

> **Где хранятся реальные значения (`SEC-SANITIZE-001`):** репозиторий всегда публичный, поэтому ниже используются плейсхолдеры. Боевые значения лежат в Supabase (`settings`: `RELAY_CASCADE`, `WS_FALLBACK_LINK`, опционально `CASCADE_CDN_CONFIG`; таблица `vpn_servers`), в `.env` / `/etc/izinet/cascade.env` и в живом `/usr/local/etc/xray/config.json`.

| Слой | Параметры (без секретов) |
|---|---|
| **Moscow Relay** (`<RELAY_VM>`, `<RELAY_IP>`, `eth0 mtu 1280`) | `haproxy` на `48390` → Xray `26.10.31 sp-ios` (`10443` `dl.google.com`, `10444` `www.microsoft.com`, `10445` `www.samsung.com`, `10446` `izinet.online`); geo-routing (`geosite:category-ru`, `geoip:ru` → `direct` Москва, DNS `77.88.8.8`/`77.88.8.1`/`8.8.8.8`, остальное → `cascade-exit`) |
| **Outbound `cascade-exit`** | `VLESS + WS + TLS`, TCP host **`<CDN_ANYCAST_IP>:443`**, `SNI=<CDN_ALIAS>`, `Host=<CDN_ALIAS>`, `path=/izinet-ws`, `alpn=["http/1.1"]`, **`fingerprint="firefox"`**, без `flow`, без `allowInsecure` (дефолт в `scripts/apply_relay_cf_cascade.py`, автоприменение из `update.sh`, идемпотентно) |
| **Gcore CDN + Cloudflare DNS** | Ресурс Gcore `<CDN_RESOURCE_ID>` (`<CDN_ORIGIN_CNAME>`, тариф PAYG free 1 TB/мес), `Status: Active`, `Aliases: <CDN_ALIAS>`, `SSL: Let's Encrypt`, `WebSockets: on`, Origin `<EXIT_IP>:443` (HTTPS); Cloudflare DNS: `CNAME <CDN_ALIAS> → <CDN_ORIGIN_CNAME>` строго **DNS only (серое облако)**; корневой `izinet.online` — **Proxied (оранжевое облако)** |
| **Amsterdam Exit** (`<EXIT_VM>`, `<EXIT_IP>`) | `nginx :3443` (`/izinet-ws` → `izinet-ws.service` `127.0.0.1:8080`, `X-Backend-Server: izinet-app`); админ-тест `cascade-ws-gcore` в `/admin/tests` |
| **Клиент Hiddify** | Профиль `MSK_AMS` вручную (не `Auto`/`balance`), `enable-fake-dns: true`, `enable-tls-fragment: false`, выключены `mixed-sni-case` и `enable-padding` |
| **Запасной CDN на будущее** | Fastly (`<FASTLY_IP_1>` / `<FASTLY_IP_2>`, проверено с Relay: `110 КБ / 0.67 с` и `48 КБ / 1.62 с`) — резерв на случай ротации Anycast IP Gcore |

### 1.2. Что проверено и НЕ работает (запрещено предлагать повторно)

- **Прямой TCP/SSH/TLS/UDP 443 и reverse SSH-туннель `127.0.0.1:2443` Relay ↔ Exit** — TCP-payload дропается с 0 Б ответа, UDP 443 не проходит (`docs/ANTI_PATTERNS.md` №13).
- **`fingerprint="chrome"` или `fp=none` на CDN WS outbound с Relay** — таймаут TLS ClientHello (`docs/ANTI_PATTERNS.md` №14).
- **Cloudflare WS `izinet.online` с Relay** (все 3 IP `<CF_IP_1>` / `<CF_IP_2>` / `<CF_IP_3>`, `TLS 1.2`, альт-порты `8443/2053/2083/2087/2096`, `fragment=tlshello`/`1-3`) — жёсткий лимит ТСПУ ~16 КБ / `11 952–12 290 Б` тела (`docs/ANTI_PATTERNS.md` №15).
- **Клиентский DNS-пул Gcore `<CDN_CUSTOMER_POOL_IP>`** (`<CDN_ALIAS>` / `<CDN_ORIGIN_CNAME>` по системному DNS) — зависает на `3 440 Б` (`docs/ANTI_PATTERNS.md` №15).
- **Проверка каскада только по 12-байтному `api.ipify.org`** — скрывает 16КБ-лимит, обязателен throughput-тест `≥ 64 КБ` (`docs/ANTI_PATTERNS.md` №15).
- **Мёртвый IP Cloudflare `<CF_DEAD_IP>` (`NL3`)** — отдаёт `403 Forbidden` (`docs/ANTI_PATTERNS.md` №15).
- **Gcore CDN без `Active` / `Aliases` / Let's Encrypt SSL / WebSockets или с оранжевым облаком в Cloudflare** — `tls: internal error` / возврат на 16КБ-лимит Cloudflare (`docs/ANTI_PATTERNS.md` №16).
- **Hiddify:** `enable-tls-fragment: true`, `mixed-sni-case: true`, `enable-padding: true` (`AP-2`), `enable-fake-dns: false` (`AP-9`), режим `Auto`/`balance` (`AP-10`).

## 2. Почему схема именно такая

| Решение | Причина |
|---|---|
| `MSK_AMS` — первый линк подписки | Это единственный профиль, который гарантированно проходит через московский relay и даёт exit IP |
| Gcore CDN Anycast WS TLS (`<CDN_ANYCAST_IP>:443/izinet-ws`, `SNI/Host: <CDN_ALIAS>`, `fp=firefox`) | Основной рабочий upstream с 27.12.2026: обходит и блокировку прямого TCP Relay↔Exit (№13), и 16КБ-лимит ТСПУ на Cloudflare `izinet.online` / Gcore `<CDN_CUSTOMER_POOL_IP>` (№15) |
| Reverse SSH tunnel exit→relay `127.0.0.1:2443` *(заблокирован с 27.12.2026)* | Ранее обходил блокировку прямого TLS; с 27.12.2026 зависает на SSH banner exchange. В `izinet-relay-tunnel.service` добавлены `-o BatchMode=yes -o ConnectTimeout=15`, чтобы юнит не зависал |
| `tcpSettings.header.type=none` на exit 2443 | Reality + `xtls-rprx-vision` несовместим с TCP HTTP header. С `http` relay получает ASCII `H` вместо VLESS |
| `RELAY_CASCADE` в Supabase | Реальная строка настроек; `***` в старом коде был багом, из-за которого sync/подписка могли не видеть relay |
| `relay_shared` в sync | Иначе cron удаляет общий UUID relay и клиенты получают `invalid request user id` |

## 2.1. Geo-routing: RU — напрямую из Москвы

На relay включены `geoip.dat`/`geosite.dat` (Xray 26.10.31, файлы от 20.11.2026) и правила:

| Правило | Outbound | Зачем |
|---|---|---|
| `geosite:category-ads-all` | `block` | Реклама не идёт ни в Москву, ни в Амстердам |
| `geosite:category-ru` | `direct` | Российские домены выходят из Москвы |
| `geoip:ru`, `geoip:private` | `direct` | Российские IP и приватные сети — напрямую |
| `tcp,udp` (остальное) | `cascade-exit` | Иностранный трафик — в Амстердам |

DNS на relay: `77.88.8.8`, `77.88.8.1`, `8.8.8.8`; `freedom` использует `domainStrategy: UseIPv4`. Без российского DNS `ya.ru` таймаутил, хотя с явным IP работал.

**Проверено 06.12.2026:**

| Запрос через `MSK_AMS` | Результат | Вывод |
|---|---|---|
| `https://api.ipify.org` | `<EXIT_IP>` | Иностранный трафик идёт в Амстердам |
| `https://ya.ru/` | `302` | Российский домен отвечает |
| `https://yandex.ru/internet` | IP `<RELAY_IP>` | Российский трафик выходит из Москвы, не из Амстердама |

Это защищает Amsterdam от российского трафика: RU-запросы не покидают московский relay.

## 2.2. Все ли инбаунды идут через каскад?

**VLESS-транспорты — да, Hysteria2 — пока нет.**

Все четыре VLESS-профиля идут через **один публичный вход `48390`**; haproxy различает их по SNI и отправляет в разные relay-inbound'ы:

| Протокол | SNI | haproxy → relay inbound | Статус |
|---|---|---|---|
| TCP Reality | `dl.google.com` | `10443` | **OK**, `200`, `<EXIT_IP>` |
| gRPC | `www.microsoft.com` | `10444` | **OK**, `200`, `<EXIT_IP>` |
| XHTTP | `www.samsung.com` | `10445` | **OK**, `200`, `<EXIT_IP>` |
| WS/TLS | `izinet.online` | `10446` | **OK** через sing-box/Hiddify, `200`, `<EXIT_IP>` |
| Hysteria2 | UDP 443 | Hysteria2-сервер на relay → Xray SOCKS `1080` | **сервер OK локально**, внешний UDP timeout |

WS использует self-signed cert на relay, поэтому в клиентском линке нужен `allowInsecure=1` (Hiddify/sing-box это поддерживает; Xray 26.11.9 уже удалил `allowInsecure`, поэтому тестировали через sing-box 1.14.8).

Hysteria2-сервер на relay поднят (`hysteria-relay.service`, UDP 443), но UDP-пакеты с текущего подключения не доходят; прямой Hysteria2 до exit тоже даёт timeout. Нужен открытый UDP-порт на стороне relay/провайдера — это инфраструктурное ограничение, не настройка Xray.

Прямые exit-профили (`izinet_OneD_Reality`, `_gRPC`, `_XHTTP`, `_Hysteria2`) остаются в подписке как fallback для сетей, где прямой TLS/UDP не блокируется. Cloudflare WS-профили работают, но идут через Cloudflare → exit, а не через relay.

**Итог:** TCP Reality, gRPC, XHTTP и WS полностью каскадируются и подчиняются RU-direct geo-routing. Hysteria2-сервер на relay работает и локально даёт exit IP, но внешний UDP 443 не доходит до relay — нужен открытый UDP-порт/проброс у провайдера.

### 2.3. Каскадные профили

| Профиль | Транспорт | Foreign probe | RU probe (`yandex.ru/internet`) |
|---|---|---|---|
| `MSK_AMS` | TCP Reality | `200`, `<EXIT_IP>` | `<RELAY_IP>` |
| `MSK_AMS_gRPC` | gRPC | `200`, `<EXIT_IP>` | `<RELAY_IP>` |
| `MSK_AMS_XHTTP` | XHTTP | `200`, `<EXIT_IP>` | `<RELAY_IP>` |
| `MSK_AMS_WS` | WS/TLS + `allowInsecure` | `200`, `<EXIT_IP>` | `<RELAY_IP>` |

После пересборки app (`Обновить из GitHub`) эти четыре профиля появятся первыми в подписке. Старые `izinet_OneD_*` и `izinet_Cloudflare_*` остаются ниже как fallback.

**Фактически подписка уже содержит только эти четыре профиля** (`MSK_AMS`, `MSK_AMS_gRPC`, `MSK_AMS_XHTTP`, `MSK_AMS_WS`): прямые exit-, Cloudflare- и Hysteria-линки не попадают в неё, пока relay healthy.

### 2.4. Hysteria2: что уже сделано и что блокирует

- На relay установлен `hysteria-relay.service` (UDP 443), outbound → Xray SOCKS `127.0.0.1:1080` → geo-routing/cascade.
- Локальная проверка на relay: Hysteria2 client → `127.0.0.1:443` → `HTTP=200`, `BODY=<EXIT_IP>`.
- С Windows/внешней сети: `timeout: no recent network activity`; проверены UDP 443, 48390, 8443, 53, 80, 8080, 2053, 2083, 2087, 2096 — все timeout. Прямой Hysteria2 до exit тоже timeout.
- Вывод: сервер и каскадный outbound рабочие; **внешний UDP не проброшен** на relay. Нужно открыть/пробросить UDP 443 (или другой UDP-порт) у провайдера relay. После этого Hysteria2-линк можно добавить в подписку.

### 2.5. Проверка конфигов, которые генерирует админка

| Генератор | Проверка | Результат |
|---|---|---|
| Hysteria2 (`/admin/hysteria/*`, `config.ts`) | `hysteria2.service` active; локальный Hysteria2 client → exit `<EXIT_IP>:443` | `HTTP=200`, `BODY=<EXIT_IP>`; админ-ссылка исправлена на `PUBLIC_HOST`/`<EXIT_IP>:443` |
| Hysteria2 `bot.service.ts` | старый линк использовал порт `24433` и hardcoded пароль | исправлено: порт `443`, пароль из `HYSTERIA_PASSWORD` |
| AmneziaWG (`AwgService`) | `status()` + `createPeer` + `buildConf` | `available:true`, 14 peers; тестовый peer `10.9.0.16` создан, `.conf` 374 bytes, PrivateKey/PublicKey 44 chars, `[Interface]`, `[Peer]`, `Endpoint`, `DNS`, `Jc/H1`; peer удалён |
| Подписка | `/api/sub/<id>` | ровно 4 линка: `MSK_AMS`, `MSK_AMS_gRPC`, `MSK_AMS_XHTTP`, `MSK_AMS_WS` |

## 3. Матрица протоколов подписки

Проверка: каждый VLESS-линк запускался локальным Xray-клиентом, запрос `https://api.ipify.org`; Hysteria2 — официальным Hysteria 2.14.0.

| # | Профиль | Протокол | Результат | Причина |
|---|---|---|---|---|
| 1 | `MSK_AMS` | VLESS TCP Reality | **OK**, `200`, `<EXIT_IP>` | Рабочий каскад через relay + Gcore CDN Anycast WS (`<CDN_ANYCAST_IP>`) |
| 2 | `izinet_OneD_Reality_IP` | VLESS TCP Reality, `:443` | FAIL, timeout | Прямой TLS к exit блокируется у текущего ISP |
| 3 | `izinet_OneD_gRPC_IP` | VLESS gRPC, `:2022` | FAIL, timeout | Прямой TLS/gRPC к exit блокируется |
| 4 | `izinet_OneD_XHTTP_IP` | VLESS XHTTP, `:2088` | FAIL, `POST ... EOF` | Прямой TLS/XHTTP к exit блокируется |
| 5 | `izinet_OneD_Hysteria2_IP` | Hysteria2 | FAIL, UDP timeout | UDP/QUIC к exit не проходит (ISP или сервер) |
| 6 | `izinet_OneD_Reality` | VLESS TCP Reality, domain | FAIL, timeout | То же, что #2 |
| 7 | `izinet_OneD_gRPC` | VLESS gRPC, domain | FAIL, timeout | То же, что #3 |
| 8 | `izinet_OneD_XHTTP` | VLESS XHTTP, domain | FAIL, `EOF` | То же, что #4 |
| 9 | `izinet_OneD_Hysteria2` | Hysteria2, domain | FAIL, UDP timeout | То же, что #5 |
| 10 | `izinet_Cloudflare_NL1` | VLESS WS TLS, `<CF_IP_1>` | **OK**, `200`, `<EXIT_IP>` | Cloudflare WS проходит, exit отвечает |
| 11 | `izinet_Cloudflare_NL2` | VLESS WS TLS, `<CF_IP_3>` | **OK**, `200`, `<EXIT_IP>` | То же |
| 12 | `izinet_Cloudflare_NL3` | VLESS WS TLS, `<CF_DEAD_IP>` | FAIL, `403 Forbidden` | IP не обслуживает этот домен/WS-путь |
| 13 | `izinet_Cloudflare_Auto` | VLESS WS TLS, `izinet.online` | **OK**, `200`, `<EXIT_IP>` | Рабочий Cloudflare-вход |

### Что это значит для клиента

- **Основной:** `MSK_AMS`.
- **Рабочие fallback:** `izinet_Cloudflare_NL1`, `izinet_Cloudflare_NL2`, `izinet_Cloudflare_Auto`.
- **Прямые Reality/gRPC/XHTTP** могут работать на другом ISP/мобильной сети, но на текущем подключении падают из-за блокировки прямого TLS к exit. Их не нужно удалять — это fallback для других сетей.
- **NL3** — мёртвый IP (403), его лучше убрать из подписки.
- **Hysteria2** требует UDP 443; на текущем подключении не проходит. Нужно проверить сервер и провайдера, а не менять relay-форму.

## 4. Что можно сделать в админке

### Уже доступно

| Действие | Где | Результат |
|---|---|---|
| Обновить приложение из GitHub | Dashboard / Maintenance → «Обновить из GitHub» | `git_update.sh` → `update.sh`: сборка, рестарт, sync timer, tunnel, header-fix |
| Geo-routing relay | `update.sh` → `scripts/apply_relay_geo_routing.py` | RU → direct (Москва), foreign → cascade-exit; идемпотентно |
| Настроить relay | Servers → Relay (каскад) | IP/SSH, exit-сервер, inbound, «Заполнить из exit» |
| Выбрать exit inbound | Relay → exit-сервер + inbound ID (41) | Параметры читаются из 3x-ui, не из хардкода |
| Включить SSH-туннель *(устарело / заблокировано с 27.12.2026 — AP-13)* | Relay → «Exit за SSH-туннелем (127.0.0.1:2443)» | Upstream идёт через tunnel, а не напрямую; с 27.12.2026 прямой TCP-payload Relay↔Exit дропается |
| Принудительно ротировать ключи relay | Relay → чекбокс `forceRotate` | Меняет pbk/sid; старые профили ломаются до обновления подписки |
| Управлять серверами/инбаундами | Servers + 3x-ui | Добавить WS/Reality/gRPC/XHTTP inbound, health-check |
| Управлять подписками | Users / Subscriptions | Состав устройств, срок, трафик |
| Routing | Routing | Синхронизация правил на VLESS-инбаунды и Hysteria2 |
| Диагностика | Tests / Maintenance | Проверки, логи, быстрые операции |
| Смотреть статус каскада | Relay → результат provision | `cascade:true`, `probeDetails`, `exitIp` |

### Чего админка не может

- **Обойти блокировку прямого TLS к exit** у конкретного ISP. Это ограничение сети; нужен relay/Cloudflare/tunnel, а не настройка формы.
- **Поднять Hysteria2**, если UDP 443 закрыт провайдером или сервер Hysteria не запущен. Нужна отдельная проверка `ss -lunp` и сервиса Hysteria.
- **Починить Cloudflare NL3**: IP `<CF_DEAD_IP>` отдаёт 403; нужен рабочий IP/домен, а не правка relay.
- **Включить per-user лимиты каскада**: общий UUID relay означает один `relay-cascade` на exit; это P2-архитектура.

> **Важно перед нажатием «Настроить relay»:** текущий app-контейнер может быть `9c7c601`, а geo-routing уже применён в relay вручную. Код `buildRelayConfig` с RU-правилами появился в `745a6ab`/`d231201`; сначала нажми «Обновить из GitHub» (или выполни `cd /opt/izinet && bash update.sh --force`), чтобы контейнер собрался из актуального `main`, и только потом снова настраивай relay. Иначе старый provision может перезаписать relay config без geo-правил.

## 5. Что нужно от пользователя

1. **Ничего не удалять** из подписки: `MSK_AMS` — основной рабочий профиль.
2. В Hiddify обновить подписку и выбрать **вручную** `MSK_AMS`, не Auto.
3. Если он недоступен — переключиться на `izinet_Cloudflare_NL1`, `NL2` или `Auto`.
4. NL3 не использовать; при желании удалить из подписки.
5. Для проверки других протоколов — тестировать на мобильной сети/другом ISP: прямые Reality/gRPC/XHTTP могут работать там, где нет блокировки TLS.
6. Секреты exit UUID/private key уже были в публичном репозитории — ротацию делать отдельным окном.

## 6. Проверка

### Клиент (Windows/Linux, Xray)

```bash
# Пример: relay-профиль
curl -sS -o /dev/null -w '%{http_code}\n' -m 15 \
  --socks5-hostname 127.0.0.1:18095 https://api.ipify.org
# Ожидаемо: 200, а body — <EXIT_IP>
```

### Сервер

```bash
# relay (основная проверка каскада через Gcore CDN Anycast WS <CDN_ANYCAST_IP>)
systemctl is-active xray haproxy
curl -4 -sS -m 15 --socks5-hostname 127.0.0.1:1080 https://api.ipify.org
# Ожидаемо: <EXIT_IP> (не <RELAY_IP>)
curl -4 -sS -m 15 --socks5-hostname 127.0.0.1:1080 -o /dev/null -w 'HTTP=%{http_code} bytes=%{size_download}\n' 'https://speed.cloudflare.com/__down?bytes=65536'
# Ожидаемо: HTTP=200 bytes=65536 (проверка отсутствия 16КБ-лимита ТСПУ)
curl -4 -sS -m 10 -o /dev/null -w '%{http_code}\n' --socks5-hostname 127.0.0.1:1080 https://ya.ru
# Ожидаемо: 302 (или 200/301)

# exit
systemctl is-active izinet-ws.service nginx izinet-relay-sync.timer
```

Скрипт `scripts/apply_relay_cf_cascade.py` применяет перевод `cascade-exit` на Gcore CDN Anycast WS TLS (`<CDN_ANYCAST_IP>:443/izinet-ws`, `SNI/Host=<CDN_ALIAS>`, `fp=firefox`) идемпотентно и сам запускает `xray run -test`, проверки `api.ipify.org`, throughput `≥ 64 КБ`, `ya.ru` и автооткат при ошибке.

### Подписка

```bash
curl -sS -A 'Hiddify/2.0' https://izinet.online/api/sub/<id> | base64 -d
```

Первый линк должен быть `vless://...@<RELAY_IP>:48390` с `sni=dl.google.com`, `flow=xtls-rprx-vision`.

## 7. Откат

| Компонент | Откат |
|---|---|
| Relay CDN WS (`cascade-exit`) | `/usr/local/etc/xray/config.json.bak.cfws.<timestamp>` (или более свежий `.bak.cfws.<timestamp>`) → `cp` обратно в `/usr/local/etc/xray/config.json` + `systemctl restart xray` |
| Exit 2443 header | `/opt/izinet/xui-db/x-ui.db.bak.header.<timestamp>` → restore + `docker restart x3-ui` |
| Relay config (tunnel backup) | `/usr/local/etc/xray/config.json.bak.tunnel.<timestamp>` → restore + `systemctl restart xray` |
| Relay settings | `/root/relay_settings.backup.<timestamp>.json` |
| App | последний образ `izinet-izinet-app:pre-update-<timestamp>` из `docker images` |
| Tunnel | `systemctl disable --now izinet-relay-tunnel.service` |
| Sync | `systemctl disable --now izinet-relay-sync.timer`; вернуть cron из `/root/crontab.backup.*` |

## 8. Ограничения

- Схема проверена с Windows-клиента; Hiddify/Karing на мобильной сети ещё нужно подтвердить.
- Прямые Reality/gRPC/XHTTP и Hysteria2 зависят от сети; на текущем ISP они не работают.
- Cloudflare NL3 — мёртвый IP; не использовать.
- Per-user лимиты каскада не реализованы (P2).
- Секреты, попавшие в публичный репозиторий, считать скомпрометированными.
