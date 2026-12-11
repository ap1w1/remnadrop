# Monitoring

В разделе **Управление → Мониторинг** можно выбрать до 200 нод и период в пределах срока хранения
(по умолчанию 90 дней). Панель сохраняет показатели раз в минуту и группирует их примерно
в 600 точек на ноду. Доступность отражает связь ноды с панелью.

График показывает среднюю скорость основного сетевого интерфейса. Для каждого направления
панель делит суммарный прирост счётчика байтов на длительность учтённых интервалов.
Она пропускает пары замеров с пропуском минуты, сбросом счётчика или сменой интерфейса.
Если подходящих пар нет, на графике остаётся разрыв. Для старых замеров без данных о времени
работы системы панель берёт разницу между отметками времени.

В API истории и CSV поля `rx` и `tx` содержат байты в секунду, а `rxTotal` и `txTotal` — последние
известные значения счётчиков в байтах за интервал. График переводит обе скорости в одну
шкалу бит/с. Например, 750 000 000 байт за 60 секунд соответствуют 100 Мбит/с.
При совместном просмотре с онлайном шкала скорости находится справа.

CPU percentage requires the bundled Linux agent; load averages are separate metrics.
The migration script creates a private `NODE_METRICS_SECRET` automatically.
For manual deployments, set a random secret of at least 32 characters in the API
environment. Each node receives its own derived bearer token. Changing the secret
revokes all node agent tokens. Tokens authorize CPU submission only.

## Install the CPU agent on each Linux node

Copy `node-metrics-agent.py` to `/opt/node-metrics-agent.py`. On the metrics page,
select exactly one node and copy its token. Create `/etc/node-metrics-agent.env`
with mode 600, replacing the three values below:

```ini
PANEL_URL=https://panel.example.com
NODE_UUID=uuid-of-this-node
NODE_METRICS_TOKEN=token-copied-from-panel
```

Create `/etc/systemd/system/node-metrics-agent.service`:

```ini
[Unit]
Description=Node CPU metrics
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=/etc/node-metrics-agent.env
ExecStart=/usr/bin/python3 /opt/node-metrics-agent.py
Restart=always
RestartSec=10
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
[Install]
WantedBy=multi-user.target
```

```bash
sudo chmod 600 /etc/node-metrics-agent.env
sudo systemctl daemon-reload
sudo systemctl enable --now node-metrics-agent
```

The first CPU sample arrives after one minute. If submissions stop for two minutes,
CPU becomes unavailable. HTTPS verification is mandatory; redirects are rejected.

## Detector settings

Управление → Мониторинг → Настройки → Детектор падений contains global rules and
per-node overrides. Nodes inherit global rules until an individual rule is saved;
“Использовать общие настройки” removes that override. Detection is disabled by
default. Configure online/combined traffic drop percentages, CPU/RAM thresholds,
the rolling baseline window, confirmation minutes and minimum baseline activity.
Empty thresholds disable individual conditions. Drops require three prior samples.
Missing data is not zero and interrupts confirmation. CPU requires the agent.
The Просмотр page shows the latest 100 threshold/recovery events. For external
delivery enable the standard Remnawave webhook settings (`WEBHOOK_ENABLED`,
`WEBHOOK_URL`, `WEBHOOK_SECRET_HEADER`). Detector settings are stored
in PostgreSQL, replacing the previous environment-only threshold configuration.

The original Metrics page is unchanged. DPI Checker is a separate placeholder
that displays “Раздел в разработке”.
