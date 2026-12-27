#!/usr/bin/env bash
# Обёртка над update.sh для кнопки «Обновить» в админке.
# Пишет понятный статус в backups/update-status.json и человекочитаемый лог в backups/git_update.log.
# Ветка деплоя: Production (именно её собирает update.sh). Переопределяется переменной DEPLOY_BRANCH.
set -uo pipefail
cd /opt/izinet 2>/dev/null || cd "$(dirname "$0")/.." || exit 1
BR="${DEPLOY_BRANCH:-Production}"
mkdir -p backups
ST=backups/update-status.json
LOG=backups/git_update.log
ts() { date '+%H:%M:%S'; }
say() { echo "[$(ts)] $*" | tee -a "$LOG"; }
write() {
  # $1 state(running|done|failed) $2 step $3 message
  printf '{"state":"%s","step":"%s","message":"%s","commit":"%s","updatedAt":"%s"}\n' \
    "$1" "$2" "$3" "$(git rev-parse --short HEAD 2>/dev/null || echo '?')" "$(date '+%Y-%m-%d %H:%M:%S')" > "$ST.tmp" && mv "$ST.tmp" "$ST"
}
: > "$LOG"
say "Старт обновления. Ветка деплоя: $BR"

write running fetch "Шаг 1 из 4: загружаю код из GitHub (ветка $BR)"
say "Шаг 1 из 4: загружаю код из GitHub"
if ! git fetch origin "$BR" >>"$LOG" 2>&1; then
  write failed fetch "Не удалось загрузить код из GitHub. Сервер не изменён."
  say "ОШИБКА на шаге 1: git fetch"; exit 1
fi

write running reset "Шаг 2 из 4: переключаю код на последнюю версию $BR"
say "Шаг 2 из 4: переключаю код на origin/$BR"
if ! git reset --hard "origin/$BR" >>"$LOG" 2>&1; then
  write failed reset "Не удалось переключить код. Сервер не изменён."
  say "ОШИБКА на шаге 2: git reset"; exit 1
fi

write running build "Шаг 3 из 4: собираю и перезапускаю приложение (1–3 минуты)"
say "Шаг 3 из 4: сборка izinet-app (update.sh --skip-git --force)"
if ! bash update.sh --skip-git --force >>"$LOG" 2>&1; then
  write failed build "Сборка или запуск не прошли. Подробности в логе. update.sh вернул предыдущий образ."
  say "ОШИБКА на шаге 3: update.sh"; exit 1
fi

write running check "Шаг 4 из 4: проверяю, что сайт отвечает"
say "Шаг 4 из 4: проверка https://izinet.online/api/health"
H=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://izinet.online/api/health || echo 000)
if [ "$H" = "200" ]; then
  write done ok "Обновление завершено. Сайт отвечает (200). Версия $(git rev-parse --short HEAD)."
  say "ГОТОВО: обновление завершено, версия $(git rev-parse --short HEAD), сайт отвечает 200"
  exit 0
fi
write failed check "Сборка прошла, но сайт не отвечает (код $H). Проверьте сервер."
say "ВНИМАНИЕ: health вернул $H"; exit 1
