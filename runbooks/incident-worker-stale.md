# Инцидент: worker heartbeat stale (DataPulseWorkerUnhealthy, critical)

Сигнал: `datapulse_worker_healthy == 0`. API при этом может быть полностью здоров —
worker живёт в том же JVM, но его смерть «тихая»: без этого детектора она видна только
по растущему backlog. Не ждать пользовательских жалоб.

## Диагностика

1. Детали состояния (изнутри контейнера):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec application wget -qO- http://127.0.0.1:8080/actuator/health 2>/dev/null || true
   ```
   При DOWN busybox-wget тела не отдаёт — тогда смотреть метрики:
   ```
   curl -s "http://127.0.0.1:9090/api/v1/query?query=time()-datapulse_worker_last_attempt_epoch_seconds"
   curl -s "http://127.0.0.1:9090/api/v1/query?query=time()-datapulse_worker_last_success_epoch_seconds"
   ```
   - attempt свежий, success stale → тики ИДУТ, но каждый падает (`ticks-failing`):
     смотреть ERROR `pipeline tick failed` в логах application — класс исключения
     указывает на причину (PersistenceException → права/БД; см. ниже);
   - оба stale → планировщик мёртв/завис (`scheduler-stalled`) → шаг 3.
2. Частый случай `ticks-failing`: БД жива (dependency up == 1), но worker-роль потеряла
   права/пароль (например, после несогласованной ручной правки БД):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -tA -U postgres -d datapulse -c "SELECT has_function_privilege('app_worker','mdm_api.claim_pipeline_events(text, text[], integer)','EXECUTE');"
   ```
   `f` → вернуть грант (только по согласованию с владельцем — выяснить, КТО отозвал):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -U postgres -d datapulse -c "GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) TO app_worker;"
   ```
3. `scheduler-stalled` или причина не найдена → перезапуск приложения (worker в том же
   контейнере; сначала evidence!):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml restart application
   ```

## Ожидаемое восстановление

`datapulse_worker_healthy == 1` в течение ~1 минуты после устранения причины; алерт
RESOLVED; backlog (если накопился) дренируется — контролировать по
[incident-backlog-growth.md](incident-backlog-growth.md).

## Evidence

Значения attempt/success age; ERROR-строки `pipeline tick failed` (класс исключения);
`tickFailures` до/после; вывод проверки грантов; время от FIRING до RESOLVED.
