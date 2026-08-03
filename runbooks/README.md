# DataPulse v0.1 — операторский handbook (controlled production pilot)

Этот каталог — исполнимые runbooks для оператора single-host пилота DataPulse.
Оператор не обязан знать внутренности кода: каждая процедура содержит предусловия,
точные команды, ожидаемые сигналы, условия прерывания и post-проверки.

## 1. Архитектура и топология

Один хост = один failure domain. Все компоненты — Docker Compose проект
`datapulse-staging` (файлы `deploy/compose.yaml` + `deploy/compose.staging.yaml`):

| Сервис | Что это | Порт на хосте |
|---|---|---|
| `database` | PostgreSQL 18 — все данные продукта (append-only, RLS) | — (внутренняя сеть) |
| `keycloak-db` | PostgreSQL 18 — хранилище Keycloak | — |
| `keycloak` | OIDC identity provider | `127.0.0.1:8081` |
| `application` | Java API + pipeline worker (ОДИН JVM) | — (проксируется web) |
| `web` | nginx: UI + `/api/` прокси | `127.0.0.1:8080` |

Observability-оверлей (`deploy/compose.ops.yaml`, управляется `node tools/ops.mjs`):

| Сервис | Порт на хосте | Назначение |
|---|---|---|
| `prometheus` | `127.0.0.1:9090` | метрики, alert-правила |
| `alertmanager` | `127.0.0.1:9093` | доставка алертов в webhook |
| `grafana` | `127.0.0.1:3000` | дашборд «DataPulse Operations» (uid `datapulse-operations`) |
| `node-exporter` | — | диск/ресурсы хоста + textfile-метрики бэкапов |

Инварианты пилота: management-порты ТОЛЬКО loopback; TLS терминируется вне DataPulse
доверенным контуром; upgrade НЕ zero-downtime; внешние потребители получают данные только
через опубликованный delivery-контракт, никогда — из БД напрямую. Для pipeline V0042
upgrade действует no-overlap: старые worker останавливаются до миграций и redrive,
новые token-claim worker запускаются после миграций (см. [incident-pipeline-quarantine.md](incident-pipeline-quarantine.md)).

## 2. Граница ответственности

- **Владелец (owner):** необратимые решения, кастодия секретов (passphrase бэкапов,
  webhook URL), авторизация production restore, ротации секретов, bundle install, NAS push.
- **Оператор:** up/status/logs, наблюдение дашборда, реакция на алерты по runbooks,
  бэкапы и их verify, дриллы восстановления в disposable-проекты, деплой в maintenance
  window с go/no-go.

**Только человек (никогда не автоматизировать):** production restore
(`node tools/restore.mjs restore ...` без `--rehearsal`), `node tools/staging.mjs reset`,
ротация секретов, установка proposed bundle, деструктивные cleanup.
**Разрешено автоматизировать:** ежечасный `node tools/backup.mjs run` (cron/планировщик),
идемпотентный `staging.mjs up`.

## 3. Секреты и конфигурация (вне git)

| Файл | Что | Команда создания |
|---|---|---|
| `~/.datapulse/staging.env` | все пароли/секреты стека | `node tools/staging.mjs gen-secrets` |
| `~/.datapulse/backup-passphrase` | ключ шифрования бэкапов | `node tools/backup.mjs gen-passphrase` |
| `~/.datapulse/alert-webhook-url` | СЕКРЕТНЫЙ URL доставки алертов | `node tools/ops.mjs ensure-secrets`, затем заменить содержимое |
| `DATAPULSE_BACKUP_TARGET_DIR` (env) | off-host каталог бэкапов (смонтированный NAS/диск) | задаёт оператор |

Копия `staging.env` лежит ВНУТРИ каждого зашифрованного бэкапа; passphrase — нет.
Потеря passphrase = невосстановимость всех бэкапов: владелец хранит копию отдельно.

## 4. SLO пилота и соответствующие сигналы

| SLO | Сигнал/метрика | Алерт |
|---|---|---|
| API/UI availability 99.0%/30д | `up{job="datapulse-app"}`, 5xx ratio | `DataPulseAppDown` |
| Oldest actionable backlog p95 < 10 мин | `datapulse_pipeline_backlog_oldest_seconds` | `DataPulseBacklogAge*` (30м/2ч) |
| Ни одно событие конвейера не брошено незаметно | `datapulse_pipeline_quarantined_events`, `datapulse_delivery_dead_letter_events`, `datapulse_publication_outcomes_total` | `DataPulsePipelineQuarantine` / `DataPulsePublicationDeadLetter` |
| Delivery freshness в targetFreshnessSeconds | `datapulse_delivery_freshness_stale` | `DataPulseDeliveryStale` |
| RPO ≤ 1ч | `datapulse_backup_last_success_timestamp_seconds` | `DataPulseBackupStale` |

Validation/business отказы (4xx/422 на команды) — НЕ инфраструктурные инциденты.

## 5. Классификация severity и эскалация

- **critical** (реакция немедленно, эскалация владельцу ≤ 30 мин, если не снято):
  `DataPulseAppDown`, `DataPulseDatabaseDown`, `DataPulseKeycloakDown`,
  `DataPulseWorkerUnhealthy`, `DataPulseBacklogAgeCritical`, `*DiskCritical`,
  `DataPulsePoolExhaustedSustained`, `DataPulseBackupStale`.
- **warning** (реакция в рабочее время, эскалация при повторении/деградации):
  остальные (`*Warning`, `DataPulseDeliveryStale`, `DataPulseGcBacklogStuck`,
  `DataPulseObservabilityStale`, `DataPulseBackupMissing`, ...).

Эскалация владельцу обязательна ДО: production restore, ротации секретов, отключения
alert-правила, любого действия из списка «только человек».

## 6. Go / No-Go чеклист (перед deploy/upgrade/restore)

1. Свежий бэкап: `node tools/backup.mjs list` — верхний ≤ 1ч, `verify` зелёный.
2. Дашборд без firing critical-алертов (кроме объекта работ).
3. Maintenance window (вс 02:00–04:00 Europe/Moscow) или явное согласование владельца.
4. План отката прочитан ([rollback.md](rollback.md) / [recovery-same-host.md](recovery-same-host.md)).
5. Announce: пользователи предупреждены о недоступности.

## 7. Сбор evidence (при любом инциденте)

```
mkdir -p ~/datapulse-evidence/$(date +%Y%m%dT%H%M%S)
cd ~/datapulse-evidence/<каталог>
node tools/staging.mjs status                                  > compose-status.txt 2>&1
docker logs --tail 2000 datapulse-staging-application-1        > app.log 2>&1
docker logs --tail 500  datapulse-staging-database-1           > db.log 2>&1
curl -s "http://127.0.0.1:9090/api/v1/query?query=ALERTS"      > alerts.json
curl -s "http://127.0.0.1:9090/api/v1/query?query=datapulse_worker_healthy" > worker.json
```

`node tools/staging.mjs status` выполняется из корня репозитория; `docker logs` берёт
контейнер по имени НАПРЯМУЮ (форма `docker compose ... logs` требует полного набора
env-переменных интерполяции и в отрыве от `staging.mjs` падает — не использовать её в
инцидентных процедурах). Приложите requestId из Problem-ответов пользователей: по нему в
`app.log` ищется полная JSON-строка ошибки.

**Важно:** `Up (healthy)` в статусе контейнера — это ТОЛЬКО liveness JVM. Тихая смерть
worker'а, недоступность зависимостей и деградация readiness при этом остаются «healthy»
на уровне Docker. Истина об инциденте — дашборд/алерты (`ALERTS`), а не колонка статуса.

## 8. Каталог runbooks

| Процедура | Файл |
|---|---|
| Ежедневная проверка здоровья | [routine-health-check.md](routine-health-check.md) |
| Деплой / первый запуск | [deploy.md](deploy.md) |
| Еженедельное обслуживание | [weekly-maintenance.md](weekly-maintenance.md) |
| Проверка бэкапов | [backup-verification.md](backup-verification.md) |
| Восстановление same-host | [recovery-same-host.md](recovery-same-host.md) |
| Восстановление clean-host | [recovery-clean-host.md](recovery-clean-host.md) |
| Upgrade | [upgrade.md](upgrade.md) |
| Rollback | [rollback.md](rollback.md) |
| Сбой миграции | [failed-migration.md](failed-migration.md) |
| Приложение недоступно | [incident-app-down.md](incident-app-down.md) |
| БД недоступна | [incident-db-outage.md](incident-db-outage.md) |
| Keycloak недоступен | [incident-keycloak-outage.md](incident-keycloak-outage.md) |
| Worker heartbeat stale | [incident-worker-stale.md](incident-worker-stale.md) |
| Рост backlog | [incident-backlog-growth.md](incident-backlog-growth.md) |
| Событие конвейера в карантине / redrive | [incident-pipeline-quarantine.md](incident-pipeline-quarantine.md) |
| Исчерпание пула БД | [incident-pool-exhaustion.md](incident-pool-exhaustion.md) |
| Нехватка диска | [incident-disk-pressure.md](incident-disk-pressure.md) |
| Delivery freshness / failed ACK | [incident-delivery-freshness.md](incident-delivery-freshness.md) |
| Ротация секретов | [secret-rotation.md](secret-rotation.md) |
