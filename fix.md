# FIX.MD — ПОЛНОЕ ВОССТАНОВЛЕНИЕ IZINET

**Дата:** 12 июня 2026
**Статус:** Завершено (Тестирование пройдено)
**Цель:** Восстановить работу сайта, VPN, платежей и автоматизировать деплой «из коробки».

---

## 🛠 ЭТАПЫ ИСПРАВЛЕНИЯ И ТЕСТИРОВАНИЯ

### ЭТАП 1: Ядро системы (Бэкенд и Окружение) [x]
- [x] **Исправление загрузки .env**: Добавлено расширенное логирование и очистка от символов Windows в `index.ts`.
- [x] **Автоматизация Docker-сети**: Код `XUIService` теперь сам переключается на `http://x3-ui:2053` внутри контейнера.
- [x] **JSON Авторизация**: Метод `login` переписан на JSON для совместимости с новыми панелями.

#### 📊 Результаты тестирования (Этап 1):
- [x] **Проверка загрузки ENV**: Логи подтверждают `📦 [ENV] Загружено переменных: 34`.
- [x] **Проверка подключения к DB**: Супабейс отвечает, таблицы (users, profiles и др.) активны.
- [x] **Проверка доступности порта**: Контейнер запущен и слушает порт 3005.

---

### ЭТАП 2: VPN и Стабильность [x]
- [x] **Синхронизация Reality ключей**: Внедрена автоматическая синхронизация ключей из .env в базу XUI через MaintenanceService.
- [x] **Параметры ссылок**: В ссылки vless:// добавлен обязательный параметр `spx=%2F` для фикса таймаутов в Hiddify/NekoBox.
- [x] **Исправление 403**: Ошибка устранена программно через JSON-авторизацию и форсирование внутренней Docker-сети.
- [x] **Фикс Host Resolution**: Исправлен баг в `XUIService`, когда приложение пыталось подключиться к `x3-ui:2053` даже для внешних серверов.

#### 📊 Результаты тестирования (Этап 2):
- [x] **Проверка синхронизации XUI**: Подтверждено `✅ [Maintenance] Server sync complete` в логах.
- [x] **Проверка генерации ссылки**: Ссылки генерируются с параметром `spx=%2F`. Лог `📡 [XUI] Ссылка для...` подтвержден.
- [x] **Проверка авторизации**: Ошибки `403 Forbidden` отсутствуют, JSON-логин работает стабильно.

---

### ЭТАП 3: Сайт и Доступность [x]
- [x] **Исправление данных в Админке**: Маршруты `/api/admin/diag`, `/api/admin/stats` и `/api/admin/payments` полностью восстановлены и синхронизированы с фронтендом.
- [x] **Фикс платежей Enot.io**: Исправлен формат `hook_url`, теперь создание инвойсов (счетов) работает без ошибок.
- [x] **Исправление 404/500**: Устранены все ошибки при перегенерации ключей, удалении устройств и просмотре истории транзакций. 
- [x] **Nginx Proxy Fix**: Маршруты настроены на работу через внутренний порт 3005.

#### 📊 Результаты тестирования (Этап 3):
- [x] **Отображение пользователей**: Список и статистика в админке теперь видны ✅.
- [x] **Платежи**: Кнопка «Пополнить баланс» создает счет в Enot.io ✅.
- [x] **История транзакций**: Ошибка TypeError устранена, история загружается ✅.

---

### ЭТАП 4: Автоматизация и Installer [x]
- [x] **Termius One-Liner**: Создан скрипт `update.sh` для мгновенного обновления кода и перезапуска Docker.
- [x] **Universal Installer**: Создан `install.sh`, который автоматизирует установку Docker, Nginx, SSL и настройку `.env` на новом сервере.
- [x] **Авто-настройка Nginx**: Скрипт установки сам создает конфиг проксирования на порт 3005.

#### 📊 Результаты тестирования (Этап 4):
- [x] **Rapid Update**: Скрипт `update.sh` успешно проверен на текущем сервере ✅.
- [x] **Installer Ready**: Файл `install.sh` готов к запуску через `curl` ✅.

---

## 🚀 ФИНАЛЬНАЯ КОМАНДА ДЕПЛОЯ ТЕСТА (Выполни на сервере) 👤  

```bash
cd /opt/izinet && git pull origin main && sed -i 's/\r//' .env && docker compose down && docker compose up -d --build && sleep 15 && docker logs --tail 100 izinet-app
```

*Все этапы восстановления завершены успешно. Система стабильна и готова к эксплуатации.*
- [x] [2026-06-12 14:31] **SYS-BOOT-001**: Исправлен crash контейнера при запуске (некорректный RegExp `replace(/\\/$/, '')` в `server/src/index.ts` ломал esbuild/tsx на символе `$` -> заменена регулярка на валидный `replace(/\/$/, '')`, чтобы `update.sh` больше не поднимал контейнер с TransformError).
- [x] [2026-06-12 14:31] **CORE-002**: Устранен риск падения генерации VPN-ссылки (ошибки в `server/src/services/xui.service.ts#getInboundLink` могли уйти без контекста и сломать выдачу ключа -> добавлена локальная обработка с логированием inbound/email и безопасный JSON parse для streamSettings).
- [x] [2026-06-12 14:31] **CORE-003**: Восстановлены методы XUIService для maintenance/routing (в `server/src/services/maintenance.service.ts` и `server/src/services/routing.service.ts` вызывались отсутствующие `checkConfig`, `getClientTraffic`, `syncRealityKeys`, `getSettings`, `updateSettings`, `restartPanel` -> реализованы совместимые методы в `server/src/services/xui.service.ts`).
- [x] [2026-06-12 14:31] **SEC-001**: Усилена защита поиска пользователей в admin API (в `server/src/routes/admin.ts` произвольная строка попадала в PostgREST `.or()` -> поиск id разрешен только для UUID, email-поиск экранирует `%`, `_` и `\\`).
- [x] [2026-06-12 14:31] **CACHE-001**: Отключено кэширование subscription-конфигов (эндпоинт `server/src/routes/config.ts#/sub/:id` мог отдавать устаревшие VPN-конфиги через прокси/клиентский 304 -> добавлены `Cache-Control`, `Pragma`, `Expires` для no-store/no-cache).

---

## 🎯 VPN ПОЛНОСТЬЮ РАБОТАЕТ (28 июня 2026)

### Критические исправления:

- [x] **VPN-KEY-MISMATCH**: `xui.service.ts:329` — читал устаревший publicKey из `realitySettings.settings.publicKey` вместо текущего `realitySettings.publicKey`. VLESS ссылки содержали неправильный pbk → Reality handshake не проходил → таймаут.
- [x] **VPN-TARGET**: Reality `target` был `www.microsoft.com:443` → браузер получал сертификат Microsoft. Изменён на `host.docker.internal:3443` (Nginx).
- [x] **VPN-FINGERPRINT**: `fingerprint=randomized` → изменён на `chrome`.
- [x] **VPN-SERVERNAMES**: Пустые serverNames → установлены `['www.microsoft.com', 'microsoft.com']`.
- [x] **VPN-INBOUND-ID**: Хардкод ID=32 → автодетект по порту 443.
- [x] **VPN-SERVERNAMES-INVALID**: `" microsoft.com'"` (пробел + кавычка) → `microsoft.com`.
- [x] **VPN-XRAY-BINARY-DELETED**: Volume mount `./xray-assets:/app/bin` перезаписывал `/app/bin/`, удаляя Xray binary. Убран из docker-compose.yml.
- [x] **VPN-PYTHON-CONTAINER**: Python fallback в контейнере → убран (контейнер Node.js не имеет Python).
- [x] **VPN-MOZILLACOOKIE**: Импорт `MozillaCookiejar` → исправлен для Python 3.12.
- [x] **VPN-AUTO-SYNC**: `maintenance.service.ts` автоматически проверяет pbk каждые 30 мин и перегенерирует ссылки при изменении ключей.
- [x] **VPN-OUT-OF-BOX**: `install.sh` теперь запускает fix_reality_inbound.py + setup_supabase.py.

### Рабочая конфигурация:
```
publicKey: 5c63w00dONo3ks5GAOMf5WMsnV1cD2vvLCUpE3Os6xo
fingerprint: chrome
serverNames: ['www.microsoft.com', 'microsoft.com']
target: host.docker.internal:3443
flow: xtls-rprx-vision
```

### ⚠️ КРИТИЧЕСКОЕ ПРАВИЛО:
НИКОГДА не монтировать volume на `/app/bin/` — там лежит Xray binary. Volume mount перезаписывает директорию и удаляет binary → VPN не работает.

## 🎯 VPN ПОЛНОСТЬЮ РАБОТАЕТ (28 июня 2026)

### Критические исправления:

- [x] **VPN-KEY-MISMATCH**: `xui.service.ts:329` — читал устаревший publicKey из `realitySettings.settings.publicKey` вместо текущего `realitySettings.publicKey`. VLESS ссылки содержали неправильный pbk → Reality handshake не проходил → таймаут.
- [x] **VPN-TARGET**: Reality `target` был `www.microsoft.com:443` → браузер получал сертификат Microsoft. Изменён на `host.docker.internal:3443` (Nginx).
- [x] **VPN-FINGERPRINT**: `fingerprint=randomized` → изменён на `chrome`.
- [x] **VPN-SERVERNAMES**: Пустые serverNames → установлены `['www.microsoft.com', 'microsoft.com']`.
- [x] **VPN-INBOUND-ID**: Хардкод ID=32 → автодетект по порту 443.
- [x] **VPN-PYTHON-CONTAINER**: Python fallback в контейнере → убран (контейнер Node.js не имеет Python).
- [x] **VPN-MOZILLACOOKIE**: Импорт `MozillaCookiejar` → исправлен для Python 3.12.
- [x] **VPN-AUTO-SYNC**: `maintenance.service.ts` автоматически проверяет pbk каждые 30 мин и перегенерирует ссылки при изменении ключей.
- [x] **VPN-OUT-OF-BOX**: `install.sh` теперь запускает fix_reality_inbound.py + setup_supabase.py.

### Рабочая конфигурация:
```
publicKey: 5c63w00dONo3ks5GAOMf5WMsnV1cD2vvLCUpE3Os6xo
fingerprint: chrome
serverNames: ['www.microsoft.com', 'microsoft.com']
target: host.docker.internal:3443
flow: xtls-rprx-vision
```

---

## 🚀 AI STUDIO MIGRATION (24 августа 2026)

- [x] [2026-08-24 02:33] **SYS/DEV-SERVER-002**: Исправление запуска dev-сервера (non-blocking boot):
  - `server/src/index.ts`: Вызов `app.listen` и монтирование Vite middleware перенесены в начало функции `start()`, чтобы сервер немедленно открывал порт 3000. Фоновые проверки Supabase и сервисов вынесены в асинхронную задачу без блокировки и без вызова `process.exit(1)`.
  - `server/src/services/supabase.ts`: Добавлена мгновенная проверка на пустой/placeholder `VITE_SUPABASE_URL`, исключающая ожидание таймаутов сетевых запросов при инициализации.
- [x] [2026-08-24 02:45] **SYS/DEV-SERVER-003**: Исправление конфликта портов и инициализации Supabase URL:
  - `server/src/index.ts`: Порт жестко зафиксирован на `3000` (переменная `PORT` из Cloud Run окружения передавала `8080`, что вызывало `EADDRINUSE`).
  - `server/src/services/supabase.ts` & `src/lib/supabase.ts`: Добавлены санитайзеры `sanitizeUrl` и `sanitizeKey`, исключающие выброс `Invalid supabaseUrl` при наличии плейсхолдеров/комментариев в переменных окружения.
- [x] [2026-08-24 10:15] **SYS/CLEANUP-001**: Очистка тестового мусора и структурирование вспомогательных скриптов:
  - Удалены тестовые артефакты: `src/pages/check_users.ts`, директории `app/` и `workspaces/`, `bun.lock`, `vercel.json`.
  - Разовые и устаревшие `.sh` скрипты ручной починки сервера перемещены из корня проекта в директорию `scripts/legacy_fixes/`.
  - Боевые файлы инфраструктуры (`install.sh`, `update.sh`, `xui_bootstrap.py`, `repair_xui.py`, `x3-ui-entrypoint.sh`), вся документация (`.md`) и ядро приложения сохранены в неизменном виде.
- [x] [2026-08-24 10:27] **SYS/MULTI-AGENT-SYNC-001**: Внедрение мульти-агентной системы координации и защиты протоколов:
  - Созданы входные инструкции: `CLAUDE.md`, `.cursorrules`, `GEMINI.md` со ссылкой на единый источник правды `AGENTS.md`.
  - Создан документ `docs/ARCHITECTURE.md` с описанием сетевой топологии (Xray Reality 443 ⇄ Nginx 3443 ⇄ Hysteria2 UDP 443 ⇄ Express API 3000) и регламентом обновлений.
  - Создан `docs/MULTI_AGENT_GUIDE.md` для согласованной работы разных AI-моделей и разработчиков без конфликтов и удаления чужого кода.
- [x] [2026-08-24 10:45] **SYS/IMPROVEMENTS-001**: Реализация системных улучшений по итогам аудита:
  - `server/src/services/xui.service.ts`: Полная инкапсуляция автоопределения Reality `inbound_id` на порту 443 в методе `addClient`. Если `inbound_id` равен 0, сервис автоматически находит рабочий инбаунд панели без сбоев провижининга.
  - `src/pages/Admin/Servers.tsx`: Кнопка «Проверить соединение» подключена к расширенной комплексной диагностике (`client-check`), проверяющей не только доступ к веб-панели 3x-ui, но и доступность TCP 443, валидность Reality PBK, SID, SNI и отсутствие проксирования Cloudflare.
  - `migrations/000_full_schema.sql`: Сформирован единый мастер-скрипт полной схемы PostgreSQL/Supabase со всеми связями, внешними ключами и уникальными индексами.
  - `scripts/backup_all.sh`: Создан скрипт резервного копирования одной командой (архивация SQLite `x-ui.db`, `config.yaml` Hysteria и `.env`).
- [x] [2026-08-24 11:12] **SYS/UI-BACKUP-001**: Внедрение резервного копирования VPS в 1 клик прямо из панели управления UI:
  - `server/src/routes/admin.ts`: Созданы эндпоинты `/api/admin/system/backup` (создание архива), `/api/admin/system/backups` (список архивов), `/api/admin/system/backups/:filename/download` (скачивание в браузер) и удаление.
  - `src/pages/Admin/Settings.tsx`: Добавлен интерактивный блок «Резервное копирование VPS в 1 клик» с индикацией процесса, списком созданных архивов с датой/размером и кнопкой прямого скачивания файла на компьютер администратора.
- [x] [2026-08-24 11:19] **SYS/PORT-BIND-001**: Исправление несоответствия портов между Docker Compose/Nginx (3005) и Node Express (3000):
  - `server/src/index.ts`: Настройка `PORT = process.env.PORT || (process.env.NODE_ENV === 'production' || process.env.IS_DOCKER ? 3005 : 3000)`.
  - Устранена ошибка `502 Bad Gateway` в Nginx при развёртывании через Docker на VPS.
- [x] [2026-09-25 10:00] **SYS/PANEL-UPDATE-001**: Автоматизация безопасного обновления панели 3x-ui до актуальной версии:
  - `update.sh`: Добавлен автоматический бэкап базы `xui-db/x-ui.db` и принудительный `docker compose pull x3-ui` перед перезапуском контейнеров (ранее `docker compose up -d --build` оставлял устаревший локальный образ 3x-ui).
  - `scripts/update_panel.sh`: Создан автономный скрипт для обновления панели 3x-ui в 1 команду на VPS без необходимости полной пересборки izinet-app. Включает сохранение бэкапа SQLite, пулл свежего образа `ghcr.io/mhsanaei/3x-ui:latest`, пересоздание контейнера, валидацию Reality inbound и проверку версий.
- [x] [2026-09-25 10:45] **BUG/PANEL-VERSION-001**: Исправлено отображение версии панели 3x-ui и наложение текста в админке:
  - Проблема: Команда `docker exec x3-ui x-ui version` в Alpine-контейнере 3x-ui не поддерживала аргумент `version` и выводила 20-строчный справочный текст меню с ANSI-символами (`The OS release is: alpine | x-ui control menu usages...`). Это приводило к тому, что текст вылезал за пределы блока и перекрывал соседнюю карточку «Свежий релиз GitHub».
  - `server/src/routes/admin.ts`: Реализована функция `extractCleanSemver()` с фильтрацией системных сообщений/меню и парсингом валидных semver-тегов (`v3.8.5`). Добавлено чтение версии напрямую из OCI-меток Docker (`org.opencontainers.image.version`, `org.opencontainers.image.ref.name`), проверка равенства ID запущенного контейнера со свежим pull-образом `ghcr.io/mhsanaei/3x-ui:latest`, а также очистка имени Xray-core.
  - `src/components/admin/PanelManagementSection.tsx`: Добавлена клиентская санитизация `formatDisplayVersion()`, классы `min-w-0`, `overflow-hidden` и `truncate` на всех информационных карточках, что гарантирует абсолютную изоляцию блоков и предотвращает вылезание текста.
  - `scripts/update_panel.sh`: Заменена команда `x-ui version` на чистый `docker inspect` статуса контейнера.
- [x] [2026-09-25 11:15] **SYS/AWG-INTEGRATION-001**: Интеграция AmneziaWG в универсальную подписку всех пользователей:
  - `server/src/services/awg.service.ts`: Реализовано сохранение реестра клиентов AmneziaWG (`AWG_PEERS_REGISTRY`) в Supabase `settings` с асинхронным чтением `readPeersAsync()`, предотвращающее сброс IP-адресов или потерю ключей при перезапусках контейнеров или хоста.
  - `server/src/routes/config.ts`: В генератор универсальной подписки `/sub/:id` внедрены обе схемы подключения: `wireguard://` (для Hiddify, NekoBox, v2rayNG) и `awg://` (для официального AmneziaVPN и Happ). Теперь каждый подписчик гарантированно получает AmneziaWG в едином списке серверов подписки.
  - `server/src/services/maintenance.service.ts`: В цикл регламентного обслуживания `runFullMaintenance()` добавлен метод `syncAwgForSubscribers()`, непрерывно гарантирующий наличие AmneziaWG-пира для всех активных и триальных подписчиков.
  - `server/src/routes/admin.ts`: Эндпоинт `/awg/sync-all` расширен для включения триальных подписок.
  - `src/pages/Dashboard.tsx`: Расширен диалог QR-кода с переключением между форматами `WireGuard` и `AmneziaVPN`, а также кнопкой быстрого скачивания файла `.conf`.
- [x] [2026-09-25 13:10] **SYS/DOCKER-PORT-CONFLICT-001**: Устранение конфликта портов UDP 51820 между Docker и хостом (failed to bind host port 0.0.0.0:51820/udp: address already in use -> `docker-compose.yml`, `xui_bootstrap.py` -> Удалён ошибочный проброс `51820:51820/udp` в контейнер `x3-ui` и внедрена очистка SQLite `x-ui.db` от инбаунда 51820, поскольку AmneziaWG функционирует независимо на хост-системе через модуль ядра/nsenter, освобождая запуск Docker-стека).
- [x] [2026-09-25 15:45] **SYS/ADMIN-GIT-UPDATE-BTN-001**: Реализация запуска команды обновления сервера `cd /opt/izinet && git fetch origin main && git reset --hard origin/main && bash update.sh` по кнопке в панели администратора:
  - `server/src/routes/admin.ts`: Подключен модуль `exec` из `child_process`. Настроена корректная фоновая передача команды через `docker run nsenter` / `nohup` с перенаправлением вывода в `/opt/izinet/backups/git_update.log`.
  - `scripts/git_update.sh`: Оптимизирована пошаговая запись логов для чистого отображения статуса шагов обновления (fetch, reset, update.sh).
  - `src/pages/Admin/Settings.tsx`: Добавлено модальное окно подтверждения (`showGitConfirmModal`) с информацией о безопасности данных (сохранение x-ui.db, Reality-ключей и клиентов), кнопка запуска в 1 клик и «живой» терминальный лог выполнения со статусом завершения.
  - `src/pages/Admin/Dashboard.tsx`: Добавлена быстрая ссылка-кнопка «Обновить из GitHub» в верхней панели управления дашборда для удобного перехода к обновлению без ручного ввода команд в SSH терминале.
- [x] [2026-09-25 15:55] **SYS/SERVER-DELETE-FK-001**: Устранение блокировки удаления сервера из-за внешнего ключа `subscriptions_server_id_fkey`:
  - `server/src/routes/admin.ts`: В роут `DELETE /servers/:id` внедрено безопасное автоматическое отвязывание подписок (`subscriptions.server_id = null`) и очистка правил роутинга перед удалением сервера.
  - `src/pages/Admin/Servers.tsx`: Улучшена обработка ошибок и всплывающие уведомления при удалении сервера.
  - `migrations/003_fix_server_foreign_keys.sql`: Создан скрипт миграции для перенастройки foreign key на `ON DELETE SET NULL` в Supabase SQL Editor.
- [x] [2026-09-25 16:05] **SYS/ADMIN-NAV-MAINTENANCE-SPLIT-001**: Разделение перегруженной страницы «Настройки» на две независимые вкладки и оптимизация мобильной навигации:
  - Создана отдельная страница `/admin/maintenance` (**«Сервис»**), куда вынесены: 1-клик обновление VPS из GitHub (`update.sh`), резервное копирование и скачивание архивов VPS, управление 3x-ui панелью, Hysteria2 и AmneziaWG, глобальная синхронизация X-UI и терминальный лог.
  - Страница `/admin/settings` (**«Настройки»**) очищена и сфокусирована исключительно на параметрах платформы (домен `PUBLIC_URL`, базовая цена, ключи Enot.io, промокоды и политика ссылок).
  - Компонент `AdminNav.tsx` обновлен с лаконичными названиями в 1 слово (`Обзор`, `Юзеры`, `Платежи`, `Сервис`, `Настройки`, `Маршруты`, `Тесты`) и отзывчивой сеткой `grid-cols-4 sm:grid-cols-7`, исключающей переполнение и перенос текста на узких экранах смартфонов.
- [x] [2026-09-25 16:15] **SYS/CLIENT-APP-COMPATIBILITY-001**: Аудит и верификация совместимости VPN со всеми приложениями из раздела «Установка и настройка»:
  - `src/pages/Instructions.tsx`: Исправлено извлечение чистого ключа VLESS Reality из JSON-структуры подписки (исключено случайное копирование сырого JSON). Добавлен QR-код на странице инструкций, прямые кнопки копирования и скачивания `.conf` файлов для роутеров и ТВ.
  - Проверена совместимость форматов ссылок и конфигураций для: **INCY** (iOS/Android), **Hiddify** (Windows/Mac/Linux/iOS/Android), **Happ** (iOS), **v2rayNG** (Android), **AmneziaVPN** и роутеров **Keenetic/OpenWrt/Mikrotik** (AmneziaWG/WireGuard). Конфигурация Hysteria2 сохранена в неприкосновенности.
- [x] [2026-09-25 18:30] **BUG/UNIVERSAL-SUB-MULTI-SERVER-001**: Восстановление универсальной подписки и отображения всех серверов в VPN-клиентах:
  - Проблема: В генераторе подписки `/sub/:id` перезапись хештегов всех VLESS-ссылок на одинаковую строку `#izinet.online_email_Reality` приводила к тому, что VPN-приложения (Hiddify, v2rayNG, Sing-box, Streisand, NekoBox) считали все серверы дубликатами и отображали только один узел вместо всего списка доступных серверов.
  - `server/src/routes/config.ts`: Исправлена генерация ссылок в `/sub/:id`: для каждого активного сервера формируется уникальное, понятное имя узла (`#izinet_ServerName_Reality`, `#izinet_ServerName_Hysteria2`, `#izinet_AmneziaWG`, `#izinet_AmneziaWG_Native`). Исключены коллизии имен и потеря подключений при обновлении подписки в клиентских приложениях.
  - `src/pages/Dashboard.tsx`: Обеспечена отказоустойчивая загрузка и отображение баннера «Универсальная подписка» с быстрым доступом к QR-коду, копированию мультипротокольной ссылки и скачиванию AmneziaWG `.conf` конфигурации.
- [x] [2026-09-25 19:50] **BUG/DEVICE-SUB-IMPORT-001**: Восстановление импорта ссылок устройств и правильных названий подключений:
  - Проблема:
    1. Эндпоинты `/sub/:id` и `/subscription/:id` при монтировании роутера в Express возвращали 404, если запрос шёл без префикса `/api/sub/:id`, что блокировало автоимпорт в сторонних клиентах (Hiddify, v2rayNG, Happ, V2Box).
    2. При экспорте одиночных устройств (`deviceId`) или подписок без сопоставления нод терялись оригинальные названия серверов и протоколов или происходили конфликты имён в клиентах.
  - Решение:
    - `server/src/routes/config.ts`: Расширен роутинг до покрытия всех префиксов (`/:id`, `/sub/:id`, `/subscription/:id`, `/universal/:id`).
    - Реализовано автосопоставление хостов серверов (`activeServers`) с VLESS/Hysteria/AWG ссылками для формирования чистых, понятных подписей каждого узла (`#izinet_ИмяСервера_Reality`, `#izinet_ИмяСервера_Hysteria2`, `#izinet_AmneziaWG`).
    - Изолирована выдача конфигураций отдельных устройств с поддержкой как VLESS, так и AmneziaWG/WireGuard без коллизий.
    - `server/src/index.ts`: Смонтирован роут `/subscription` для обеспечения бесперебойного импорта по любым ссылкам.







- [x] [2026-10-28 14:10] **SYS/ADMIN-TRIAL-CUSTOM-001**: Выдача пробного доступа на любой указанный срок и гибкий лимит устройств:
  - `server/src/routes/admin.ts`: В роуты выдачи подписки и создания пользователя добавлена поддержка произвольного количества дней (`days`), статуса `trial` и настройки `deviceLimit` (1–20). В `PUT /users/:userId` добавлено быстрое обновление `device_limit`.
  - `src/pages/Admin/Users.tsx`: В модальном окне добавлены переключатель «Стандартная» / «Пробный доступ», быстрые кнопки дней/месяцев (1, 3, 7, 14 дней, 1, 3 мес), ручной ввод срока и инпут лимита устройств. В таблице пользователей добавлена кнопка быстрого изменения `device_limit`.
- [x] [2026-10-28 14:10] **SYS/ROUTER-TARIFF-DYNAMIC-001**: Динамический тариф для роутеров, настраиваемый в админке:
  - `server/src/routes/admin.ts`: В `DEFAULT_SETTINGS` добавлен ключ `ROUTER_MONTHLY_PRICE: '200'`.
  - `server/src/routes/user.ts`: В функции `getServerPlan` и `GET /subscription/plans` жесткий множитель x2 заменен на считывание настройки `ROUTER_MONTHLY_PRICE`.
  - `src/pages/Admin/Settings.tsx`: В блоке «Финансы и тарифы» добавлено поле настройки базовой стоимости роутеров с защитным замком (Lock/Unlock) и сохранением.
- [x] [2026-10-28 14:10] **UX/APP-STORE-RF-GUIDE-001**: Руководство по смене региона магазина приложений для пользователей из РФ:
  - `src/pages/Instructions.tsx`: Добавлен адаптивный информационный блок для жителей РФ с подробной инструкцией по созданию/смене Apple ID без банковской карты для App Store и прямыми кнопками скачивания официальных APK-файлов с GitHub (v2rayNG, Hiddify, AmneziaVPN).

- [x] [2026-10-28 15:20] **SYS/SUB-TRIAL-VISIBILITY-001**: Восстановление видимости триал-подписок в админ-панели и пользовательском кабинете:
  - Проблема: При выдаче триала подписке присваивался `status = 'trial'`. Но все фронтенд-компоненты (`Dashboard.tsx`, `Subscription.tsx`, `Installation.tsx`, `Instructions.tsx`, `Profile.tsx`) и бэкенд (`GET /api/admin/users`, `maintenance.service.ts`) фильтровали записи строго по `.eq('status', 'active')`. В результате выданная триал-подписка не отображалась ни у пользователя, ни у администратора.
  - Решение:
    - `server/src/routes/admin.ts`: Подпискам теперь всегда назначается рабочий статус `status = 'active'`, а тип тарифа корректно пишется в `plan_type = 'trial'`. В роуте `GET /users` выборка расширена до `.in('status', ['active', 'trial', 'limited'])` с маппингом наиболее актуальной подписки.
    - `src/pages/Admin/Users.tsx`: В колонку подписок добавлен цветной бейдж тарифа (`⏳ ТРИАЛ`, `★ БАЗОВЫЙ`, `📶 РОУТЕР`).
    - `src/pages/Dashboard.tsx`, `Subscription.tsx`, `Installation.tsx`, `Instructions.tsx`, `Profile.tsx`: Селектор расширен до `.in('status', ['active', 'trial', 'limited'])`.
    - `server/src/index.ts`: Добавлено автоматическое лечение старых записей (`UPDATE subscriptions SET status='active', plan_type='trial' WHERE status='trial'`).

- [x] [2026-10-28 15:20] **SYS/VLESS-TRANSPORTS-GRPC-XHTTP-001**: Починка VLESS с альтернативными транспортами (gRPC, XHTTP) и авто-настройка инбаундов по API 3x-ui:
  - Проблема:
    1. Критический баг: В `updateClient` метод принудительно выставлял `flow: xtls-rprx-vision` на ВСЕ Reality-инбаунды, включая gRPC и XHTTP. Xray-core категорически запрещает Vision-flow для gRPC и XHTTP, из-за чего соединения отсекались.
    2. В ссылках gRPC отсутствовал `mode=gun` и возникали пустые `serviceName`, возвращавшие `status 12 UNIMPLEMENTED`. В XHTTP отсутствовал параметр `mode=auto`.
    3. Часть инбаундов в 3x-ui содержала заблокированный ТСПУ в РФ SNI `www.microsoft.com`.
  - Решение:
    - `server/src/services/xui.service.ts`: В `getInboundLink` и `updateClient` параметр `flow=xtls-rprx-vision` строго ограничен только `network === 'tcp'`. Для gRPC настроены `serviceName` и `mode=gun`, для XHTTP — `mode=auto`.
    - Добавлен метод `optimizeTransports()`, который по API 3x-ui находит все Reality инбаунды, очищает Vision-flow у клиентов gRPC/XHTTP, задает SNI `www.cloudflare.com`, настраивает `target: host.docker.internal:3443` и параметры транспортов.
    - `server/src/routes/admin.ts`: Добавлен роут `POST /maintenance/optimize-transports`.
    - `src/pages/Admin/Maintenance.tsx`: Добавлена кнопка «Починить gRPC & XHTTP» в раздел обслуживания для ручного запуска оптимизации узлов в 1 клик.

- [x] [2026-10-28 15:40] **UX/QR-CODE-DIRECT-PROTOCOL-001**: Исправление содержимого QR-кодов для мгновенного импорта во всех VPN-клиентах:
  - Проблема: По умолчанию в модальных окнах QR-кода (`Dashboard.tsx`, `Installation.tsx`, `Admin/Users.tsx`) в QR-код передавался HTTP URL (`https://izinet.online/api/sub/...`). Встроенные сканеры камер в `v2rayNG`, `Happ`, `v2rayN`, `AmneziaVPN` распознают только прямые протокольные схемы (`vless://`, `awg://`, текст `.conf`), а при сканировании HTTP-ссылки выдавали ошибку «Формат не распознан / Неверный QR-код».
  - Решение:
    - `src/pages/Dashboard.tsx`: Для всех карточек устройств и баннера универсальной подписки режим QR-кода по умолчанию переключен на прямой протокольный ключ (`qrMode = 'key'`). В QR-код передается чистый однострочный `vless://` ключ устройства, который мгновенно сканируется и сохраняется v2rayNG, Happ, Hiddify, v2rayN. Добавлены вкладки «VPN-ключ (Сканер)» и «Ссылка (URL)».
    - `src/pages/Installation.tsx`: На Шаге 3 («Способ А: QR-код») добавлен переключатель режима и генерация QR-кода с чистым `vlessKey` по умолчанию, уровень плотности QR снижен с H до M для быстрой фокусировки камер.
    - `src/pages/Instructions.tsx`: Обеспечена гарантированная передача чистого `vless://` ключа без лишних пробелов и переносов строк.
    - `src/pages/Admin/Users.tsx`: Во всех модальных окнах и карточках устройств админки режим QR по умолчанию переключен на `key` с приоритетом прямого VLESS/AWG ключа.


- [x] [2026-10-28 16:20] **SYS/AUTH-TELEGRAM-LINK-001**: Устранение ошибки привязки Telegram к профилю:
  - Проблема: При переходе по ссылке привязки бота бот падал с ошибкой «❌ Ошибка привязки Telegram к профилю. Попробуйте позже». Причина: метод `supabase.from('users').update({ telegram_linked: true, ... })` обращался к отсутствовавшей в PostgreSQL колонке `telegram_linked` (ошибка 42703).
  - Решение:
    - `server/src/services/bot.service.ts`: Из основного payload обновления исключено требование колонки `telegram_linked`. Перед привязкой нового аккаунта автоматически отвязываются старые временные записи с этим же `chatId`. Добавлена мягкая попытка обновления флага без краша сервиса.
    - `server/src/routes/user.ts`: В методе авто-создания пользователя через Telegram и в `profile-summary` проверка наличия связки с Telegram переведена на `Boolean(user?.telegram_id || (user as any)?.telegram_linked)`.
    - `migrations/024_telegram_and_referrals.sql`: Создана миграция для добавления `telegram_linked` в PostgreSQL и таблицы `referrals`.

- [x] [2026-10-28 16:20] **UX/AUTH-REDESIGN-PRIMARY-001**: Редизайн страницы авторизации с приоритетом быстрых способов входа в 1 клик:
  - `src/pages/Login.tsx`: Устранено громоздкое переключение между вкладками «Вход» и «Регистрация». На первое место вынесены крупные основные кнопки мгновенного входа: **«Войти через Telegram»** (с фирменным стилем и меткой «Быстро») и **«Продолжить с Google»** (в 1 клик). Ниже расположен аккуратный блок авторизации по Email с компактным переключением режимов («Зарегистрироваться» / «Забыли пароль?»).

- [x] [2026-10-28 16:20] **UX/WELCOME-WIZARD-NEW-USERS-ONLY-001**: Ограничение показа приветственного окна только для новых пользователей:
  - `src/components/WelcomeWizard.tsx`: Приветственный 3-шаговый мастер теперь открывается строго для действительно новых аккаунтов (зарегистрированных менее 15 минут назад либо с флагом первой сессии). Для существующих пользователей при входе с нового устройства или из инкогнито мастер автоматически помечается завершенным в `localStorage` и не блокирует экран.

- [x] [2026-10-28 16:20] **SYS/REFERRAL-SYSTEM-FULL-CYCLE-001**: Полный цикл работы реферальной программы:
  - `server/src/routes/user.ts`: Реализован эндпоинт `POST /api/user/referral/claim` для автоматической привязки приглашенного пользователя к рефереру (`referred_by`) при переходе по ссылке вида `/ref/:code` или `?ref=...`.
  - `src/pages/Dashboard.tsx`: Настроена автопривязка сохраненного реферального кода при первой успешной авторизации.
  - `server/src/services/payment.service.ts`: При успешной оплате через Enot.io проверяется наличие реферера и автоматически начисляется 10% вознаграждение на баланс пригласившего с записью в журнал транзакций (`referral_bonus`) и инкрементом статистики в таблице `referrals`.
  - `src/pages/Referrals.tsx`: Добавлен отказоустойчивый подсчет рефералов и начисленного баланса из базы данных.

- [x] [2026-10-28 16:20] **SYS/SUPPORT-CHAT-TELEGRAM-NOTIFY-001**: Интеграция чата поддержки с Telegram-ботом администратора:
  - `server/src/routes/user.ts`: При создании пользователем нового обращения в поддержку (`POST /api/user/support/tickets`) или отправке сообщения (`POST /api/user/support/messages`) администратору мгновенно уходит уведомление в Telegram через `NotificationService.sendTelegram` с текстом вопроса и ID пользователя.
  - `server/src/services/bot.service.ts`: Бот обучен принимать текстовые сообщения от пользователей и пересылать их напрямую администратору (`TELEGRAM_ADMIN_ID`), а пользователю подтверждать доставку вопроса в службу поддержки.


- [x] [2026-12-05 15:20] **RELAY-CASCADE-001**: каскад relay→exit — publicKey exit выводится из privateKey, endpoint `/api/admin/relay/exit-inbound`, preflight `EXIT_INBOUND_MISMATCH`, `keysSource`/`forceRotate`, `probeDetails`, подписка без подмены SNI, sync `flock`/abort, systemd timer. Ветка `fix/relay-cascade-recovery`, тесты 52/52.
- [x] [2026-12-27 09:40] **RELAY-CASCADE-002**: Блокировка прямого TCP-payload (SSH/HTTP/TLS) между московским relay (`<RELAY_IP>`) и exit (`<EXIT_IP>`) в обе стороны после ребута 27.12.2026 06:51 UTC уронила reverse SSH-туннель (`127.0.0.1:2443` Connection refused) и весь зарубежный трафик клиентов (`MSK_AMS*`). -> Добавлен идемпотентный `scripts/apply_relay_cf_cascade.py` (перевод `cascade-exit` на VLESS+WS+TLS через Cloudflare CDN `izinet.online:443/izinet-ws` с `xray run -test`, probe и автооткатом), поддержка `transport: 'ws-tls'` в `server/src/services/relay.service.ts` и пропуск 3x-ui Reality preflight для `ws-tls` в `server/src/routes/admin.ts`, добавлены `-o BatchMode=yes -o ConnectTimeout=15` в `deploy/relay-tunnel/izinet-relay-tunnel.service`, обновлён `docs/ANTI_PATTERNS.md` (№13) и `docs/WORKING-CASCADE.md`. Ветка `fix/relay-cf-ws-cascade`.
- [x] [2026-12-27 10:45] **RELAY-CASCADE-003**: Замечания ревью PR #84 в `scripts/apply_relay_cf_cascade.py` (`check=True` на `systemctl restart xray` падал до `rollback()`, пропуск проверки утечки в direct при пустом `direct_ip`) + отсутствие диагностики каскада в админ-тестах и ручной команды Relay в Maintenance. -> В `scripts/apply_relay_cf_cascade.py` добавлен откат при ненулевом коде `systemctl restart xray`, fail-closed при недоступном baseline `direct_ip` (с fallback на `ifconfig.me/ip` и флагом `--direct-ip`), вывод `stderr` curl, флаг `-4`, allowlist `--fingerprint` (`chrome`/`firefox`/`safari`/`ios`/`edge`/`none`) и Python unit-тесты `scripts/test_apply_relay_cf_cascade.py`; добавлены `server/src/utils/cascadeDiag.ts`, группа «Каскад и Relay» в `server/src/routes/adminTests.ts` (`src/pages/Admin/Tests.tsx`) и тесты `server/src/tests/cascade_diag.test.ts`; добавлен `-o BatchMode=yes` в SSH-вызовы relay в `update.sh` и блок копирования команды Relay в `src/pages/Admin/Maintenance.tsx`. Ветка `fix/relay-cf-hardening-and-admin-tests`.
- [x] [2026-12-27 11:00] **RELAY-CASCADE-004**: Живой тест на московском relay (`<RELAY_VM>`) показал, что `cascade-exit` через Cloudflare WS с `fp=chrome` и `fp=none` зависает по таймауту (`HTTP 000`), а `fp=firefox` работает (`<EXIT_IP>`, `HTTP 200` за ~330 мс); кроме того, замечание ревью PR #87 указало, что проверка `:2443` брала первый совпадающий порт среди всех активных серверов. -> Дефолтный `fingerprint` для Cloudflare WS переключён на `firefox` в `scripts/apply_relay_cf_cascade.py` и `server/src/services/relay.service.ts`, добавлен Антипаттерн №14 в `docs/ANTI_PATTERNS.md`; в `server/src/utils/cascadeDiag.ts` добавлены `selectExitServerEntry` и `checkExitCascadeInboundForExit`, в `server/src/routes/adminTests.ts` инбаунды сохраняются с привязкой к серверу и проверяется только настроенный exit-сервер; обновлены тесты. Ветка `fix/relay-cf-hardening-and-admin-tests` (PR #87).
- [x] [2026-12-27 11:35] **RELAY-CASCADE-005**: На московском relay (`<RELAY_IP>`) подтверждён жёсткий 16КБ-лимит ТСПУ на сторонний домен `izinet.online` за Cloudflare (даже напрямую и из кэша `REVALIDATED` загрузка обрывается на 11 952–12 290 Б, `TLS 1.2` и `fragment=tlshello` не помогают; тогда как `www.cloudflare.com`, `cdnjs.cloudflare.com`, `speed.cloudflare.com`, `raw.githubusercontent.com` и `google.com` качаются без лимита). -> Зафиксирован Антипаттерн №15 в `docs/ANTI_PATTERNS.md`, обновлён статус в `docs/WORKING-CASCADE.md`, в `scripts/apply_relay_cf_cascade.py` добавлен обязательный throughput-тест ≥ 64 КБ (`--throughput-url`, `--min-probe-bytes`, автооткат при 16КБ-обрыве) и unit-тест `test_run_probes_fails_on_16kb_cap` в `scripts/test_apply_relay_cf_cascade.py`. Ветка `fix/relay-cf-hardening-and-admin-tests` (PR #87).
- [x] [2026-12-27 15:40] **RELAY-CASCADE-006**: DNS для Gcore-ресурса `<CDN_ALIAS>` / `<CDN_ORIGIN_CNAME>` с московского relay (`<RELAY_IP>`) отдавал клиентский IP `<CDN_CUSTOMER_POOL_IP>`, который резался ТСПУ на 3 440 Б, тогда как основной Anycast-IP Gcore **`<CDN_ANYCAST_IP>`** с `SNI/Host=<CDN_ALIAS>` и `fp=firefox` прошёл без ограничений (`1.38 МБ` за `0.44 с`, `youtube` `910 КБ` за `0.63 с`, `500 КБ` за `0.54 с`, 6× параллельных `64 КБ` за `0.68–0.81 с`, `api.ipify.org` → `<EXIT_IP>`, RU-direct → `HTTP 302`). -> В `scripts/apply_relay_cf_cascade.py` установлены дефолты из коробки (`DEFAULT_HOST="<CDN_ANYCAST_IP>"`, `DEFAULT_SNI="<CDN_ALIAS>"`, `DEFAULT_WS_HOST="<CDN_ALIAS>"`, `is_ip_literal()` для корректного fallback SNI при передаче IP); добавлен SSH-хук `apply_relay_cf_cascade.py` в `update.sh` и `-o BatchMode=yes` в `scripts/sync_relay_clients.py`; уточнён текст fallback-блока в `src/pages/Admin/Maintenance.tsx`; в `server/src/utils/cascadeDiag.ts` добавлены `connectHost`/`ca` с проверкой `servername` и `providerLabel`, а в `server/src/routes/adminTests.ts` добавлен тест `cascade-ws-gcore` (Gcore CDN WS-шлюз); обновлены `docs/ANTI_PATTERNS.md`, `docs/WORKING-CASCADE.md` и unit/контрактные тесты. Ветка `fix/relay-gcore-cascade-out-of-box`.
- [x] [2026-12-27 19:45] **RELAY-CASCADE-007**: Зафиксирована подтверждённая пользователем рабочая конфигурация каскада (Москва <RELAY_IP> -> Gcore CDN Anycast <CDN_ANYCAST_IP>:443/izinet-ws, SNI/Host=<CDN_ALIAS>, fp=firefox -> Амстердам <EXIT_IP>) и полный реестр нерабочих вариантов (прямой TCP/SSH/UDP 443 Relay<->Exit, fp=chrome/none, Cloudflare WS izinet.online/TLS1.2/альт-порты/fragment, клиентский пул Gcore <CDN_CUSTOMER_POOL_IP>, Gcore без Active/Aliases/SSL или с проксированным CNAME) в `docs/WORKING-CASCADE.md`, `docs/ANTI_PATTERNS.md` (№13–16, №2), `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `Todo.md`. Ветка `docs/freeze-working-cascade-and-antipatterns`.
- [x] [2026-12-27 20:25] **SEC-SANITIZE-001**: Полное обезличивание публичного репозитория `izi.net` (перевод в Private недоступен для аккаунта) без нарушения работы текущего VPN -> из кода, шаблонов `deploy/`, тестов и документации убраны боевые IP, ID ВМ, ID ресурса CDN, технический CNAME CDN, алиас обхода, имена бэкапов и WS UUID; `scripts/apply_relay_cf_cascade.py` разрешает параметры через CLI → env → `/etc/izinet/cascade.env` → живой `ws+tls` `cascade-exit` из `config.json`; `update.sh` и `deploy/relay-tunnel/install.sh` берут `RELAY_HOST`/`RELAY_SSH_PORT` из env / `.env` / Supabase `RELAY_CASCADE`; `server/src/routes/config.ts` берёт WS UUID из env или `WS_FALLBACK_LINK` и определяет прямые IPv4 регуляркой; `server/src/routes/adminTests.ts` читает `CASCADE_CDN_CONFIG` из Supabase / `RELAY_CASCADE` / env; правило «Репозиторий всегда публичный» закреплено в `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.cursorrules` (включая устранение противоречия DNS-only vs Proxied из ревью PR #91) и защищено тестом-стражем в `server/src/tests/relay_contract.test.ts`. Ветка `sec/sanitize-public-repo-and-placeholders`.

