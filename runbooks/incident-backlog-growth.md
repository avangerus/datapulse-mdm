# Инцидент: рост backlog (DataPulseBacklogAge*/DataPulsePublicationDeadLetter)

Сигналы: `datapulse_pipeline_backlog_oldest_seconds` > 30 мин (warning) / > 2 ч
(critical) по consumer'ам matching/golden/publication; отдельный сигнал
`datapulse_delivery_dead_letter_events > 0` — события, окончательно похороненные после
исчерпания retry-бюджета (скрытая потеря публикаций).

## Диагностика

1. Кто копит: панель «Pipeline backlog» дашборда — какой consumer растёт.
2. Worker жив? `datapulse_worker_healthy` — если 0, сначала
   [incident-worker-stale.md](incident-worker-stale.md) (backlog — следствие).
3. Worker жив, но backlog растёт:
   - **publication**: панель «Publication outcomes» — устойчивый поток `retry` =
     внешний webhook-приёмник недоступен/медленен. Проверить целевую систему
     (`PUBLICATION_WEBHOOK_URLS`). Backlog дренируется сам после её починки.
   - **matching/golden**: смотреть WARN `consumer <X> failed on event <id>` в логах
     application — одно «ядовитое» событие ретраится вечно и держит oldest-age.
     Класс исключения и eventId в JSON-строке. Эскалация владельцу с этим eventId —
     решение о ручном dead-letter принимает владелец.
4. Dead-letter > 0: найти события:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -U postgres -d datapulse -c "SELECT DISTINCT a.event_id, a.consumer, o.event_type, o.occurred_at FROM mdm_delivery.delivery_attempt a JOIN mdm_delivery.outbox_event o ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id WHERE a.status='dead-lettered' ORDER BY o.occurred_at;"
   ```
   Каждый — к владельцу: это потенциально недоставленная публикация.

## Ожидаемое восстановление

После устранения причины backlog дренируется со скоростью ~batch-size/тик; oldest-age
падает ступенчато; алерты самоочищаются. Свежий `ingest → мастер-запись` сценарий
проходит за минуты.

## Запрещено без владельца

Удалять/править строки outbox_event и delivery_attempt (append-only; руками — никогда).

## Evidence

Панель backlog (скрин/значения), WARN-строки с eventId, вывод dead-letter запроса,
время дренирования.
