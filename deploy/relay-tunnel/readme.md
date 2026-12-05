# Relay tunnel: exit → relay

Когда relay не может установить TLS к публичному exit (TCP открыт, но TLS-рукопожатие зависает), используется обратный SSH-туннель:

```
relay xray cascade-exit 127.0.0.1:2443
  → sshd на relay
  → SSH-туннель, инициированный exit
  → exit 127.0.0.1:2443 (VLESS Reality)
```

## Установка

На exit (где работает `izinet-app` и есть SSH-доступ к relay):

```bash
sudo bash deploy/relay-tunnel/install.sh
```

`update.sh` вызывает установщик автоматически.

## Проверка

```bash
systemctl status izinet-relay-tunnel.service
journalctl -u izinet-relay-tunnel.service -n 30 --no-pager
ssh -p 48390 root@104.143.201.3 "ss -ltnp | grep 2443"
```

На relay должен быть `LISTEN 127.0.0.1:2443` от `sshd`.

## В админке

В форме Relay включить **«Exit за SSH-туннелем (127.0.0.1:2443)»**. Тогда upstream host/port = `127.0.0.1:2443`, а UUID/publicKey/shortId/SNI/flow берутся из exit.

## Откат

```bash
systemctl disable --now izinet-relay-tunnel.service
rm -f /etc/systemd/system/izinet-relay-tunnel.service
systemctl daemon-reload
```
