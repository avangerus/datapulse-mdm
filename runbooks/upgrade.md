# Upgrade (не zero-downtime)

Для миграций V0040–V0042 действует обязательный **no-overlap**: старый application/worker
останавливается и подтверждается остановленным **до** применения миграций и до любого redrive.
Generation fence делает устаревший ACK безопасным, но не отменяет побочный эффект, который
старый worker мог выполнить до ACK. Rolling upgrade со смешанными worker-версиями запрещён.

**Предусловия:** maintenance window; go/no-go чеклист (README §6) — в т.ч. СВЕЖИЙ
проверенный бэкап (это и есть план отката при миграциях); целевой коммит назван
владельцем; прочитан [rollback.md](rollback.md).

## Шаги

1. Зафиксировать текущее состояние:
   ```
   git rev-parse HEAD                # старый коммит — записать для rollback
   node tools/backup.mjs run         # свежий бэкап прямо перед upgrade
   node tools/backup.mjs verify <путь нового бэкапа>
   ```

2. Перейти на целевой коммит:
   ```
   git fetch && git checkout <целевой-коммит>
   git log --oneline <старый>..<целевой> -- database/migrations   # есть ли НОВЫЕ миграции?
   ```

3. Если новых миграций НЕТ → шаг 5. Если ЕСТЬ — сначала остановить старый application/worker
   и проверить, что ни один старый worker не продолжает тикать:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml stop application
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml ps application
   ```
   В выводе не должно быть работающего `application`; при сомнении — STOP и дождаться
   завершения/истечения старых worker leases по [incident-pipeline-quarantine.md](incident-pipeline-quarantine.md).
   Только после этого применить миграции к остановленной application при работающей БД,
   по одной, в порядке номеров:
   ```
   node tools/migration-checksum.mjs database/migrations/V00XX__<имя>.sql
   ```
   — сверить вывод с записью в `database/migrations/checksums.json` (совпадение hash
   обязательно; расхождение = STOP, миграция подменена).
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -v ON_ERROR_STOP=1 -U postgres -d datapulse -f /docker-entrypoint-initdb.d/V00XX__<имя>.sql
   ```
   **Ожидается:** завершение без ERROR. При ERROR → [failed-migration.md](failed-migration.md),
   НЕ переходить к шагу 5.

4. Повторить шаг 3 для каждой новой миграции по возрастанию номера. До запуска нового
   application не выполнять redrive и не возвращать старый worker в работу.

5. Пересобрать и перезапустить приложение (даунтайм начинается здесь):
   ```
   node tools/staging.mjs up
   ```
   **Ожидается:** healthy все сервисы.

6. Пост-проверки:
   - [routine-health-check.md](routine-health-check.md);
   - `DataPulseWorkerUnhealthy` не firing через 5 минут;
   - выборочный пользовательский сценарий (вход + просмотр данных);
   - новый бэкап: `node tools/backup.mjs run` (первый бэкап новой схемы).

## Условия прерывания

- Расхождение checksum миграции → STOP, эскалация владельцу (supply-chain подозрение).
- ERROR применения миграции → [failed-migration.md](failed-migration.md).
- Шаг 5 не выходит в healthy → [rollback.md](rollback.md).

## Evidence

Старый/новый коммиты; вывод применения каждой миграции; вывод `staging.mjs up`;
результаты пост-проверок; фактическая длительность даунтайма.
