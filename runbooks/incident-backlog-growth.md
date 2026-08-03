# Инцидент: рост backlog (DataPulseBacklogAge*)

Сигналы: `datapulse_pipeline_backlog_oldest_seconds` > 30 мин (warning) / > 2 ч
(critical) по consumer'ам matching/golden/publication.

Отдельный сигнал `datapulse_pipeline_quarantined_events{consumer} > 0` (алерты
`DataPulsePipelineQuarantine` и, для publication, `DataPulsePublicationDeadLetter`) означает
не «рост backlog», а событие, доведённое до терминального карантина. У него свой runbook:
[incident-pipeline-quarantine.md](incident-pipeline-quarantine.md).

## Диагностика

1. Кто копит: панель «Pipeline backlog» дашборда — какой consumer растёт.
2. Worker жив? `datapulse_worker_healthy` — если 0, сначала
   [incident-worker-stale.md](incident-worker-stale.md) (backlog — следствие).
3. Worker жив, но backlog растёт:
   - **publication**: панель «Publication outcomes» — устойчивый поток `retry` =
     внешний webhook-приёмник недоступен/медленен. Проверить целевую систему
     (`PUBLICATION_WEBHOOK_URLS`). Backlog дренируется сам после её починки.
   - **matching/golden**: смотреть WARN `consumer <X> failed on event <id> (<класс>)`
     в логах application. Классификация в скобках — это то, что решает судьбу события:
     - `event:*` — отказ принадлежит самому событию. Бюджет попыток горит; после его
       исчерпания событие уходит в карантин и **перестаёт** держать backlog.
     - `infrastructure:*` — отказ принадлежит инфраструктуре под событием. Бюджет НЕ
       горит: событие будет ретраиться с нарастающей паузой, пока причина не устранена.
       Устойчивый рост backlog с `infrastructure:*` — это указатель на зависимость
       (БД, сеть, привилегии), а не на данные.
     - `unclassified:*` — классификатор не узнал тип отказа. Такое событие ретраится
       как инфраструктурное (чтобы не хоронить настоящую работу), поэтому именно оно
       способно держать backlog долго. Эскалация владельцу с этим кодом: в
       классификатор нужен новый случай.
4. Сколько событий уже отказывались хотя бы раз:
   `datapulse_pipeline_retrying_events` по consumer'ам. Рост этого показателя без роста
   карантина — обычно инфраструктурная причина.

## Что изменилось в V0040

Раньше детерминированно отказывающее событие ретраилось **вечно** и держало oldest-age
до ручной операции в БД. Теперь у matching и golden есть ограниченный бюджет попыток и
терминальный карантин, поэтому одно плохое событие больше не может удерживать backlog:
оно уходит в карантин и становится видимым отдельно. Рецепт «записать dead-lettered
руками через psql», который был здесь раньше, **устарел и запрещён** — вместо него
есть authority-bound redrive, см. [incident-pipeline-quarantine.md](incident-pipeline-quarantine.md).

## Ожидаемое восстановление

После устранения причины backlog дренируется со скоростью ~batch-size/тик; oldest-age
падает ступенчато; алерты самоочищаются. Свежий `ingest → мастер-запись` сценарий
проходит за минуты.

## Запрещено без владельца

Удалять/править строки `outbox_event` и `delivery_attempt` (append-only; руками —
никогда). Записывать `dead-lettered` вручную — тоже: терминальность выводит БД, ручная
запись обходит бюджет и аудит.

## Evidence

Панель backlog (скрин/значения), WARN-строки с eventId и классом отказа, значения
`datapulse_pipeline_retrying_events` и `datapulse_pipeline_quarantined_events`,
время дренирования.
