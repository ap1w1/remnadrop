# RemnaDrop — nodes, DPI Checker and automations

This changeset adds node operations to the Remnawave 2.8.1 development fork. It is a DEVELOPMENT build and has not been exercised against a live PostgreSQL database, Xray node, or a paid DPI Checker account.

## Резервный IPv6 для управления нодой

Откройте **Ноды → Редактировать ноду**. Под основным адресом укажите **Резервный IPv6** этой же ноды без квадратных скобок, порта, префикса сети и идентификатора интерфейса. Поддерживаются глобальные адреса и частные ULA. Пустое поле оставляет прежнее подключение. Новое поле также доступно при создании ноды.

1. Проверьте, что API нужной ноды слушает тот же порт на IPv6. При прямом подключении маршрут должен работать из контейнера панели. Если настроен SOCKS5, поддержка адресов IPv6 нужна на прокси. Отдельный агент на ноде не требуется.
2. Оставьте включённым **Переключаться на IPv6 при потере связи**. Панель пробует резервный адрес при сетевой ошибке подключения. Если используют два SOCKS5-прокси, панель сначала пробует их для текущего адреса, затем для второго. Настроенный основной прокси сохраняется на обоих маршрутах. Резервный прокси без основного означает прямое подключение с запасным маршрутом через прокси.
3. Переключатель **Возвращаться на основной адрес при восстановлении связи** управляет плановой проверкой основного адреса при работе на резерве. По умолчанию оба переключателя включены. При выключенном автовозврате основной адрес остаётся запасным на случай потери IPv6.
4. Сохраните изменения. Обычная проверка состояния запускается каждые 10 секунд. Карточка и таблица показывают маршрут после успешной проверки API. Состояние «Резерв IPv6» сохраняется между перезапусками. Проверка основного адреса перед возвратом должна получить рабочую статистику ноды.

Транспорт использует штатный mTLS. Укажите адрес именно этой ноды. При сохранении поля панель не сравнивает сертификаты двух адресов по отпечатку. Ошибки авторизации, сертификата или ответа HTTP не запускают повтор отправленной управляющей команды. При проверке возврата отказ основного адреса оставляет рабочий резерв активным. Переключение само по себе не перезапускает Xray, не меняет адрес клиентского хоста, квоты или ссылки подписок.

Панель регистрирует переход `node.ipv6_failover` и возврат `node.ipv6_restored` после фактического изменения состояния. Для Telegram и вебхуков используются общие каналы уведомлений нод. Для браузера проверьте выбор событий и исключения нод. Вебхук содержит в `data` поля `uuid`, `name`, `isUsingBackupIpv6`.

### Настройка через API

`PATCH /api/nodes` принимает адрес и переключатели. Для удаления резерва передайте `"backupIpv6": null`. Поле `isUsingBackupIpv6` доступно только для чтения. Существующие ноды после миграции сохраняют прежний маршрут, пока не задан IPv6.

```json
{
  "uuid": "11111111-1111-4111-8111-111111111111",
  "backupIpv6": "2001:db8::20",
  "ipv6FailoverEnabled": true,
  "ipv6AutoReturn": true
}
```

Для первой проверки используйте тестовую ноду с двумя адресами. Убедитесь, что при недоступности только IPv4 мониторинг, команды и выдача пользователя продолжают работать через IPv6. После восстановления IPv4 проверьте смену статуса, запись в журнале и отсутствие повторов уведомления.

## Автоматическая смена IPv4 после проверки DPI

Откройте **Ноды → Автоматизации → Резерв IPv4 с повторной проверкой DPI**. Шаблон создаётся выключенным. Настройки действующих правил при обновлении сохраняются. Новые поля добавляет миграция `20261219020000_automation_ip_rotation`.

### Подготовка

1. В настройках ноды откройте **IP адреса**. Добавьте резервные публичные IPv4, уже назначенные этой ноде. Проверьте их, пока основной адрес работает. Нужен доступ к API ноды через каждый резерв на том же порту. Сверка сертификата помогает исключить другую ноду с открытым портом. При сетевом отказе основного адреса панель может использовать сохранённое подтверждение. После смены адреса управления, порта или прокси проверьте резерв заново.
2. Убедитесь, что хосты привязаны к нужной ноде. При единственном явно указанном IPv4 панель сама определит исходный адрес и сохранит его в пуле при первой смене. Если у хостов разные IP, добавьте текущий адрес нужной группы и нажмите **Выбрать**. Общие хосты нескольких нод требуют отдельной привязки.
3. Для прямого IP оставьте Cloudflare выключенным. Для домена настройте в панели аккаунт Cloudflare с правами на чтение и изменение DNS, привяжите зону и включите её автосинхронизацию. В действии смены IP включите **Обновлять DNS-привязки ноды в Cloudflare**. Для цепочки CNAME подключите и зону конечной A-записи. При единственном исходном IPv4 панель определит его из A-записей даже у ноды только с доменными хостами.
4. Настройте ключ и баланс DPI Checker. Выберите ноду, доступные VLESS-хосты проверяемого адреса и регионы. Шаблон использует обычные и мобильные точки России. Если тариф DPI не включает мобильные проверки, уберите их. При выборе нескольких нод создаётся отдельное правило для каждой со своими хостами.
5. Нажмите **Проверить сценарий**. Проверьте исходный IP, количество резервов, число прямых хостов, домены и время ожидания. Предпросмотр обращается к API, но не запускает платную проверку и не меняет адреса. **Запустить** выполняет реальные действия с подтверждением. Включайте автоматический режим после проверки на тестовой ноде.

### Когда происходит переключение

| Этап | Что делает панель |
|---|---|
| Обнаружение | Раз в минуту проверяет API ноды через активный IPv4 хостов. Шаблон ждёт 5 минут сетевой недоступности одного и того же IP. Переход управления на IPv6 не скрывает этот отказ. Ошибки авторизации и сертификата не считаются сетевым отказом. |
| Подтверждение | DPI Checker проверяет доступность выбранных хостов. По умолчанию нужен отказ минимум в двух разных регионах. Точки мобильного и обычного доступа в одном регионе считаются вместе. Неопределённый результат, неполные данные или тайм-аут останавливают смену. |
| Выбор IPv4 | Сначала идут ещё не использованные адреса, затем использованные наиболее давно. Панель проверяет каждый кандидат через API ноды. Неподтверждённые IP пропускаются. Адреса, с которых уже ушли в этом запуске, повторно не берутся. |
| Изменение | В прямых хостах заменяется только прежний IP. Обновлённый адрес попадёт в приложение при обновлении подписки. Для доменных хостов обновляются согласованные A-записи Cloudflare. Имена хостов, CNAME, адрес управления и настройки Xray сохраняются. |
| Ожидание | Пауза до следующего DPI равна большему из заданного интервала и максимального TTL записей. Например, для паузы 5 минут и TTL 600 секунд панель ждёт как минимум 10 минут. Для Auto TTL и проксируемой записи предусмотрено 300 секунд. |
| Повтор | Для обычных DNS-имён панель проверяет A-ответ через свой резолвер. Пока возвращается старый адрес, оплачивать новую проверку не нужно. Если за 15 минут после паузы ответ не обновился, выполнение прерывается. Для проксируемых имён и явных привязок без совпадения имени прямое сравнение с IP источника неприменимо. После ожидания доступность проверяет DPI. |
| Завершение | Если порог недоступности больше не достигнут, панель оставляет выбранный IP. Если отказ подтверждается, переходит к следующему резерву. По умолчанию допускается 3 смены, включая первую, и до 4 раундов DPI. Пауза между запусками отсчитывается от завершения. |

**Если API ноды доступен, а у клиентов перестал работать VPN**, используйте для запуска «Падение онлайна» или «По интервалу» с теми же действиями DPI и смены IPv4. Географическую блокировку при работающем API сам триггер «Активный IPv4 недоступен» не обнаружит.

### Расходы и остановка

- Каждая проверка DPI платная. Один раунд может включать несколько заданий. `DPICHECKER_AUTOMATION_MAX_COST_USD` ограничивает сумму оценок за один запуск одного правила, по умолчанию 1 USD. Это не общий дневной бюджет. При недостатке бюджета для повторной проверки новая смена не выполняется. Итоговое списание определяет провайдер.
- Повторная проверка включается только в последнем действии `rotate_ip` после DPI с ожиданием, в ветке `dpi_unavailable`. Допустимы 1–10 смен и 1–1440 минут между сменой и проверкой. Ожидание переживает перезапуск планировщика. Журнал показывает переходы, результаты и время следующей проверки.
- Запуск останавливается при исчерпании резерва, ошибке DNS или изменении проверяемого адреса. Последний установленный IP остаётся активным. При частичном отказе Cloudflare часть записей уже могла измениться. Сверьте журнал и записи перед повторным запуском.
- У доменов с другим DNS-провайдером автоматическое обновление не поддерживается. У привязанных к нескольким нодам или неоднозначных записей переключение блокируется. Успешный ответ DNS из панели не гарантирует, что кеш каждого клиента уже обновился.
- Поле «Интервал» в пуле IPv4 задаёт самостоятельную ротацию прямых IP по таймеру. Для смены только после подтверждения DPI оставьте его пустым. Ручная смена в пуле не обновляет DNS.

### Пример запроса

Администратор может проверить правило через `POST /api/node-automations/preview`, затем создать его тем же телом через `POST /api/node-automations`. Подставьте UUID ноды и её хоста. В этом примере у хоста доменное имя, включена автосинхронизация зоны Cloudflare. Для хоста с прямым IP укажите `"updateCloudflare": false`.

```json
{
  "name": "Проверка и смена IPv4",
  "node_uuid": "11111111-1111-4111-8111-111111111111",
  "enabled": false,
  "trigger_type": "ip_unavailable",
  "duration_minutes": 5,
  "cooldown_minutes": 60,
  "failure_policy": "stop",
  "actions": [
    {
      "type": "dpi_check",
      "hosts": ["22222222-2222-4222-8222-222222222222"],
      "location": "russia",
      "gate": { "minUnavailableRegions": 2, "timeoutMinutes": 15 }
    },
    {
      "type": "rotate_ip",
      "when": "dpi_unavailable",
      "updateCloudflare": true,
      "rolling": { "maxAttempts": 3, "waitMinutes": 5 }
    }
  ]
}
```

## Navigation and UX

- Desktop and mobile: **Nodes** → **Monitoring** (View / Settings), **DPI Checker**, **Automations**.
- В окне «Редактировать ноду» нажмите **IP адреса** слева от «Действия». Здесь можно добавить резервный IPv4, повторить проверку и переключить адрес связанных хостов. Адрес управления нодой и настройки Xray сохраняются.
- DPI Checker: API key settings, current balance, region/optimal PoPs/custom PoPs, host selection, cost estimate/confirmation, live progress, recent jobs, result rows.
- User → node quotas: choose each node, set limit in GiB/MiB/bytes, reset period, alert threshold, view progress and reset one node without resetting the rest.
- Monitoring: separate view and settings, common and per-node detector rules.

## Database and secrets

Run the existing supported install/migration procedure against a **backup copy** of your 2.8.1 database first. New migrations:
- `20261120180000_dpi_ip_automations` (already supplied in fork archive)
- `20261120181000_dpi_credentials` (new encrypted key table)

DPI Checker key is sent via `PUT /api/dpi-checker/settings` (admins only), verified by `/profile`, then encrypted with AES-256-GCM before storage. The plaintext token is never returned to the client or stored in job rows. It is held only in process memory during API requests. Use a stable `DPICHECKER_ENCRYPTION_KEY` environment variable containing at least 32 random characters; as a backwards-compatible fallback the system uses `APP_SECRET` / `JWT_AUTH_SECRET`. Rotating this key without migrating the ciphertext renders the saved DPI token unreadable. To avoid key loss, set and back up `DPICHECKER_ENCRYPTION_KEY` securely and independently.

`DPICHECKER_API_KEY` can still be set as an environment variable if no key is saved through the panel. The panel never displays or exposes the stored token. The status endpoint returns only configured/source/timestamp; profile returns the balance. For mobile Russia checks the provider requires paid API eligibility; see the provider API documentation.

Automation webhook actions use the standard Remnawave webhook queue and `WEBHOOK_SECRET_HEADER`. Enable `WEBHOOK_ENABLED` and set `WEBHOOK_URL` before using them. Each action keeps its selected HTTPS destination; the event `node_automation.triggered` can be enabled or disabled in the regular notifications configuration.

## Endpoints

All routes below have the existing `/api` prefix and require panel authentication/appropriate node scope. Secret writes additionally require ADMIN:

- `GET /dpi-checker/settings`: { configured, source, updatedAt } (no credential)
- `PUT /dpi-checker/settings`: `{ "apiKey": "..." }`; validates key remotely, stores encrypted
- `DELETE /dpi-checker/settings`: deletes panel credential (falls back to environment if set)
- `GET /dpi-checker/profile`: returns `balance` and `currency: USD`
- `GET /dpi-checker/pops?location=russia[&optimal=true]`
- `GET /dpi-checker/checks`, `GET /dpi-checker/checks/:id`
- `POST /dpi-checker/checks/prepare`: `{ "hosts":["host-uuid"], "location":"russia" }` (optional `pop_ids`); creates expiring test identity, computes paid estimate
- `POST /dpi-checker/checks/:id/start`: rechecks estimate then submits paid job with idempotency key
- `DELETE /dpi-checker/checks/:id`: cancel prepared or still-pending check
- `GET /nodes/:uuid/ip-pool`, `POST /nodes/:uuid/ip-pool` (`ip`, optional `rotationMinutes`)
- `POST /nodes/:uuid/ip-pool/probe` (`ip`), `POST /nodes/:uuid/ip-pool/:id/rotate`, `DELETE /nodes/:uuid/ip-pool/:id`
- `GET /node-automations`, `GET /node-automations/executions`, `POST /node-automations`, `PUT /node-automations/:id`, `DELETE /node-automations/:id`
- Existing node quota APIs: `GET /users/:userUuid/node-quotas`, `PUT /users/:userUuid/node-quotas/:nodeUuid`, `POST /users/:userUuid/node-quotas/:nodeUuid/reset`.

## Design and operational safeguards

DPI Checker uses temporary Remnawave VLESS credentials and never writes URIs to check history; terminal jobs trigger account removal. Scheduler polls every 20 seconds. UI polls every 15 seconds; actual progress originates from provider response. Manual paid checks require cost preview confirmation. Automations intentionally issue paid checks as an action selected by the administrator; automatic DPI runs enforce a server-side `DPICHECKER_AUTOMATION_MAX_COST_USD` cap (default USD 1 per run), revalidated at execution; total account budgets are not implemented.

Добавляйте публичные IPv4, уже назначенные серверу. Панель открывает отдельное защищённое соединение с API ноды на её порту управления и запрашивает статистику. Сертификат должен быть выдан центром сертификации панели и совпадать по отпечатку SHA-256 с сертификатом на основном адресе. Если основной адрес недоступен, для сравнения используется ранее подтверждённый отпечаток этой ноды. Дополнительный агент не требуется. Проверка не меняет настройки и не проверяет подключение клиента по VLESS.

Правила поддерживают условия по онлайну, доступности ноды, восстановлению соединения и отказу активного IPv4. Отсутствие свежих метрик не считается падением онлайна. Допускаются ветки по результатам DPI, изменение видимости хостов, подписанные вебхуки, смена IPv4 и DNS. Автоматического отката уже выполненных внешних запросов нет.

## Verification and limitations

- `node check-syntax.cjs` checks TypeScript/TSX source parses without syntax diagnostics.
- Full `npm ci`/`tsc`/Nest build did not finish in the execution environment because dependency installation timed out. It is **NOT VERIFIED** that the changed project compiles or that migrations execute successfully.
- Before release: compile on Node 24 per upstream fork README; test migrations on a restored copy of production DB, verify credentials across restarts, use sandbox test account, confirm quota enforcement with concurrent nodes, fail/recover automation and IP failover on disposable nodes, test active subscriptions, and security-review automatic paid actions.
