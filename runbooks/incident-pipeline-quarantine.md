# Инцидент: событие конвейера в карантине (DataPulsePipelineQuarantine / DataPulsePublicationDeadLetter)

Сигнал для любого consumer: `datapulse_pipeline_quarantined_events{consumer} > 0`.
Для publication дополнительно действует `datapulse_delivery_dead_letter_events > 0`; детализация —
`datapulse_pipeline_quarantined_events{consumer}` и
`datapulse_pipeline_quarantined_oldest_seconds{consumer}`.

Что это значит: обработчик отказал на этом событии детерминированно, событие исчерпало
ограниченный бюджет попыток и **сохранено** в терминальном карантине. Это не потеря
данных: исходный факт в `outbox_event` неизменяем, история попыток append-only, а
остальные события конвейера продолжают обрабатываться. Требуется решение человека.

## Диагностика

1. Что именно в карантине (tenant-bound, роль `mdm:configure`):

   ```
   GET /api/v1/pipeline/quarantine?limit=50
   ```

   Ответ даёт по каждой записи: `eventId`, `consumer`, `eventType`, `aggregateType`,
   `aggregateId`, `correlationId`, `quarantinedAt`, `attempts`, `lastErrorCode`,
   `failureClass`, `redriveCount`; для следующей страницы передаётся `nextPageToken`.

2. Читать `lastErrorCode` — он и есть диагноз:

   | Код | Что произошло | Что делать |
   |---|---|---|
   | `event:55000` | Сработал cluster guard модели (например, превышен `maxClusterSize`, конфликт уникального атрибута, cannot-link между кластерами) | Исправить модель или разобрать кластер через stewardship, затем redrive |
   | `event:23514` / `event:22007` / `event:22001` | Нарушение целостности или формата — конфликтующие данные | Разобрать конфликт в данных, затем redrive |
   | `event:22023` | Обработчик получил недопустимый вход (например, модель ещё не опубликована) | Устранить предусловие, затем redrive |
   | `infrastructure:*` | Не должно приводить к карантину: бюджет не горит | Если такое встретилось — эскалация, это дефект классификатора либо сработал class-blind потолок |
   | `unclassified:*` | Классификатор не узнал тип отказа | Эскалация владельцу: нужен новый случай в классификаторе |

3. Один и тот же `eventId` может быть в карантине для одного consumer'а и при этом
   нормально обработан другим — это ожидаемо, карантин всегда per-consumer.

4. Проверить, не растёт ли `redriveCount` без прогресса: redrive без устранения причины
   просто сожжёт бюджет заново и вернёт событие в карантин. Это не опасно, но
   бессмысленно.

## Инвариант развёртывания V0042

Миграции V0040–V0042 и worker с token claim/ACK вводятся только в режиме **без смешанных
версий**:

1. остановить все старые pipeline-worker и дождаться завершения/истечения их claim-lease;
2. применить миграции V0040, V0041 и V0042;
3. развернуть worker, использующий `claim_pipeline_events_with_token` и token ACK;
4. запустить worker и только после этого разрешить redrive.

Старый ACK после смены redrive generation отклоняется базой (`claim token required after
redrive generation changed`), но это не отменяет побочный эффект, который старый worker мог
успеть выполнить до ACK. Поэтому rolling deployment с одновременными старыми и новыми
worker запрещён; перед redrive подтверждайте, что старых процессов нет.

## Redrive (после устранения причины)

```
POST /api/v1/pipeline/quarantine/{eventId}/redrive
Idempotency-Key: <uuid>
X-Correlation-Id: <uuid>
{ "consumer": "matching", "reason": "maxClusterSize модели поднят до 12, версия v2 опубликована" }
```

Свойства, на которые можно опираться:

- требуется роль `mdm:configure`; она проверяется **в БД** против
  `mdm_security.actor_role_binding`, а не только по scope в токене;
- `reason` обязателен и попадает в неизменяемый аудит (`pipeline-event.redriven`);
- redrive нацелен ровно на **один** consumer;
- consumer, который уже доставил это событие, повторно запущен быть не может —
  запрещено и функцией, и триггером таблицы;
- redrive возможен **только** для события в состоянии quarantined: «подтолкнуть»
  живое или ожидающее backoff событие нельзя;
- повтор с тем же `Idempotency-Key` возвращает тот же результат и не создаёт вторую
  запись;
- история не удаляется и прошлые попытки не мутируют — добавляется watermark, после
  которого бюджет считается заново.

Автоматического бесконечного redrive нет и не будет: возврат работы в конвейер — всегда
явное решение человека.

## Ожидаемое восстановление

После redrive событие снова становится claimable на ближайшем тике. При устранённой
причине оно доходит до `delivered`, `datapulse_pipeline_quarantined_events` возвращается
к 0 для этого consumer; для publication `datapulse_delivery_dead_letter_events` также
возвращается к 0. Соответствующий алерт гаснет сам (`send_resolved`). Бизнес-результат ровно один: команды воркера идемпотентны по
детерминированному ключу, поэтому повторная обработка того же события не создаёт дублей.

## Запрещено без владельца

- Писать `dead-lettered` или любые строки `delivery_attempt` руками через psql.
- Удалять или править `outbox_event`, `delivery_attempt`, `delivery_redrive` —
  все три append-only и защищены триггерами.
- Делать redrive «на всякий случай», не назвав и не устранив причину.

## Evidence

Вывод `GET /api/v1/pipeline/quarantine` до и после, `lastErrorCode`, что именно было
исправлено, `reason` из аудита, значения
`datapulse_pipeline_quarantined_events` / `datapulse_delivery_dead_letter_events`
до и после, время до `delivered`.
