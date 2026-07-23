# Инцидент: worker heartbeat stale (DataPulseWorkerUnhealthy, critical)

Сигнал: `datapulse_worker_healthy == 0`. API при этом может быть полностью здоров —
worker живёт в том же JVM, но его смерть «тихая»: без этого детектора она видна только
по растущему backlog. Не ждать пользовательских жалоб.

## Диагностика

1. Первичная истина — метрики (busybox-wget внутри контейнера НЕ отдаёт тело при
   HTTP 503, поэтому health-эндпоинт при DOWN выглядит «пустым» и неотличим от сетевой
   ошибки — не полагаться на него для диагноза):
   ```
   curl -s "http://127.0.0.1:9090/api/v1/query?query=time()-datapulse_worker_last_attempt_epoch_seconds"
   curl -s "http://127.0.0.1:9090/api/v1/query?query=time()-datapulse_worker_last_success_epoch_seconds"
   curl -s "http://127.0.0.1:9090/api/v1/query?query=datapulse_worker_tick_failures"
   ```
   (счётчик неудачных тиков экспортируется под именем `datapulse_worker_tick_failures`).
   Дополнительно код ответа health виден так (заголовки идут в stderr wget -S):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec application wget -S -qO- http://127.0.0.1:8080/actuator/health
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
   `f` → вернуть грант ТОЛЬКО по явной санкции владельца. Честное ограничение: штатная
   конфигурация PostgreSQL пилота НЕ логирует DDL произвольных сессий — атрибуция «кто
   отозвал» средствами runbooks обычно НЕВОЗМОЖНА; решение о восстановлении принимает
   владелец на основании того, санкционировались ли изменения БД, а не найденного автора:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -U postgres -d datapulse -c "GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) TO app_worker;"
   ```
3. `scheduler-stalled` или причина не найдена → перезапуск приложения (worker в том же
   контейнере; сначала evidence!):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml restart application
   ```

## Ожидаемое восстановление

`datapulse_worker_healthy == 1` не позднее ~1 минуты после устранения причины (обычно
уже через десятки секунд — 1 минута это верхняя граница, не SLA); алерт RESOLVED;
backlog (если накопился) дренируется — контролировать по
[incident-backlog-growth.md](incident-backlog-growth.md).

## Evidence

Значения attempt/success age; ERROR-строки `pipeline tick failed` (класс исключения);
`tickFailures` до/после; вывод проверки грантов; время от FIRING до RESOLVED.
