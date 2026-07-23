# Инцидент: база данных недоступна (DataPulseDatabaseDown, critical)

Сигнал: `datapulse_dependency_up{dependency=~"database|database-worker"} == 0`;
readiness приложения DOWN (liveness остаётся UP — контейнер приложения НЕ перезапускается,
это штатная деградация); команды пользователей получают ошибки.

## Диагностика

1. `node tools/staging.mjs status` — состояние `database`.
2. `node tools/staging.mjs logs database` — типовые картины:
   - `FATAL: password authentication failed` для app_runtime/app_worker — секреты
     рассинхронизированы (кто-то менял staging.env?) → [secret-rotation.md](secret-rotation.md)
     раздел «рассинхронизация»;
   - `No space left on device` → [incident-disk-pressure.md](incident-disk-pressure.md);
   - crash-recovery цикл после жёсткого рестарта хоста — дождаться завершения recovery
     (обычно минуты), НЕ прерывать;
   - контейнер Exited → шаг 3.
3. Запуск: `docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml start database`
   (или `restart database` если завис). **Ожидается:** healthy, зависимые сигналы
   восстанавливаются сами: dependency gauges → 1, readiness UP, worker догоняет backlog.
4. Повторные падения БД подряд → повреждение данных вероятно →
   [recovery-same-host.md](recovery-same-host.md) (go/no-go владельца).

## Ожидаемые сигналы при восстановлении

`DataPulseDatabaseDown` RESOLVED; кратковременно возможны `DataPulseWorkerUnhealthy` /
`DataPulseBacklogAgeWarning`, которые самоочищаются по мере дренирования — см.
[incident-backlog-growth.md](incident-backlog-growth.md), если не очистились за 15 минут.

## Abort

Никогда не удалять volume `postgres-data` в рамках этого runbook — это территория
recovery с бэкапом и решением владельца.

## Evidence

Логи database за окно инцидента; вывод `pg_stat_activity` (если БД жива);
временная шкала алертов; длительность недоступности (для отчёта по SLO).
