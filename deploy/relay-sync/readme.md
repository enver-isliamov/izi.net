# Relay sync: systemd timer

Синхронизация клиентов relay каждые 5 минут с JSON-логом и защитой от параллельных запусков.

## Установка

На exit-сервере (где работает `izinet-app` и `x3-ui`):

```bash
sudo bash deploy/relay-sync/install.sh
```

Скрипт:
- ставит `izinet-relay-sync.service` и `.timer`;
- создаёт `/var/log/izinet/`;
- включает таймер;
- комментирует старую cron-строку `sync_relay_clients.py` (с бэкапом в `/root/crontab.backup.*`).

## Проверка

```bash
systemctl list-timers izinet-relay-sync.timer
systemctl start izinet-relay-sync.service
journalctl -u izinet-relay-sync.service -n 80 --no-pager
tail -n 50 /var/log/izinet/sync_relay.log
```

Ожидаемо в логе: `sync.relay.done` с `clients` >= 2 и `relay=<IP>`.

## Откат

```bash
systemctl disable --now izinet-relay-sync.timer
rm -f /etc/systemd/system/izinet-relay-sync.service \
      /etc/systemd/system/izinet-relay-sync.timer \
      /etc/systemd/system/izinet-alert@.service
systemctl daemon-reload
# вернуть cron из /root/crontab.backup.<ts>, если он нужен
```

## Почему не cron

Cron не даёт блокировку, нормальный stderr-лог и `OnFailure`. Таймер запускает тот же скрипт, но с `flock` и журналом.
