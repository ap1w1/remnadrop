# Проверка резервных IP на ноде

Панель больше не считает открытый TCP-порт доказательством принадлежности IP ноде. При проверке она соединяется с резервным IP на TCP-порт `30271`, отправляет случайный одноразовый запрос и проверяет подпись ответа. Агент на ноде отвечает, только если соединение пришло именно на проверяемый адрес и этот IPv4 назначен её сетевому интерфейсу. Подпись привязана к UUID ноды, IP и одноразовому запросу. Адреса интерфейса, Xray и хосты при проверке не изменяются.

При обновлении старые статусы TCP-проверки сбрасываются. Автоматическое и ручное переключение на резервный IP допускается только после новой успешной проверки. Каждое переключение выполняет её повторно.

## Установка на каждой ноде Linux

1. Установите `python3` и `iproute2`. Скопируйте `node-ip-proof-agent.py` из релиза форка на ноду в `/opt/remnadrop/node-ip-proof-agent.py`.
2. В панели откройте **Ноды → Управление → нужная нода → Управление IP** и нажмите **Токен агента**. Кнопка доступна администратору при настроенном `NODE_METRICS_SECRET` панели. Токен отдельный для каждой ноды.
3. Создайте `/etc/remnadrop-node-ip-proof.env` с правами `0600`:

```ini
NODE_UUID=uuid-этой-ноды
NODE_IP_PROOF_TOKEN=токен-из-панели
```

4. Создайте `/etc/systemd/system/remnadrop-node-ip-proof.service`:

```ini
[Unit]
Description=RemnaDrop node IP proof
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/remnadrop-node-ip-proof.env
ExecStart=/usr/bin/python3 /opt/remnadrop/node-ip-proof-agent.py
Restart=always
RestartSec=5
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
RestrictAddressFamilies=AF_INET AF_UNIX

[Install]
WantedBy=multi-user.target
```

5. Запустите сервис: `sudo systemctl daemon-reload && sudo systemctl enable --now remnadrop-node-ip-proof.service`. Разрешите входящий TCP `30271` **только с исходящего IP сервера панели**, в том числе если панель выходит через NAT. Проверьте с панели доступность порта и нажмите значок повторной проверки у IP.

Агент не требует root и не меняет сетевые настройки. Если адрес есть только за NAT или не назначен интерфейсу ноды, проверка не пройдёт. При ошибке агент не выдаёт подпись и переключение не выполняется. При смене `NODE_METRICS_SECRET` панели нужно заново скопировать токены на ноды.
