# Инцидент: delivery freshness / failed ACK / зависшие snapshot и GC

Сигналы: `DataPulseDeliveryStale` (installed-снапшот подписки старше её
targetFreshnessSeconds), `DataPulseDeliveryAckFailed` (потребитель сообщил FAILED),
`DataPulseSnapshotBuildStuck` (BUILDING > 15 мин), `DataPulseGcBacklogStuck`
(RECLAIMED с недочищенным payload > 30 мин).

## Ключевая модель

Delivery — pull-контракт: потребитель сам строит/забирает снапшот и подтверждает ACK.
STALE чаще означает «потребитель давно не приходил или не подтверждал», а не поломку
DataPulse. Сторона DataPulse отвечает за: сборку снапшота (BUILDING→READY), выдачу
частей, приём ACK.

## Диагностика

1. Какие подписки: `datapulse_delivery_freshness_stale` — счётчик; детали по подпискам
   доступны deliery-admin'у через API `GET /api/v1/delivery/subscriptions/{id}/status`
   (state, ageSeconds, lastError*). Список подписок:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -U postgres -d datapulse -c "SELECT s.id, s.entity_type, s.active, s.target_freshness_seconds, c.display_name FROM mdm_delivery.delivery_subscription s JOIN mdm_delivery.delivery_consumer c ON c.tenant_id=s.tenant_id AND c.id=s.consumer_id WHERE s.active;"
   ```
2. **DeliveryStale**: со стороны DataPulse проверить, что READY current существует и
   отдается (см. status API). Если да — причина у потребителя: связаться с владельцем
   подписки (его цикл обновления реплики стоит). Если READY нет — см. BuildStuck.
3. **AckFailed**: `lastErrorCode/lastErrorMessage` из status API — это сообщение
   ПОТРЕБИТЕЛЯ о его стороне установки. Передать владельцу подписки. Со стороны
   DataPulse убедиться, что новый snapshot собирается (потребитель заберёт исправленный).
4. **SnapshotBuildStuck**: builder заблокирован или упал между фазами:
   ```
   ... psql -U postgres -d datapulse -c "SELECT id, subscription_id, state, cut_at, created_at FROM mdm_delivery.delivery_snapshot WHERE state='BUILDING' ORDER BY cut_at;"
   ... psql -U postgres -d datapulse -c "SELECT pid, wait_event_type, left(query,90) FROM pg_stat_activity WHERE query ILIKE '%build_delivery_snapshot%';"
   ```
   Висящий держатель advisory-lock — как в [incident-pool-exhaustion.md](incident-pool-exhaustion.md)
   шаг 2. Осиротевший BUILDING (процесса нет) безвреден: следующий build подписки создаст
   новое поколение; алерт погаснет, когда осиротевшая строка перестанет быть новейшей
   BUILDING (или по решению владельца).
5. **GcBacklogStuck**: cleanup не дренирует. Проверить, что worker жив
   ([incident-worker-stale.md](incident-worker-stale.md)); в логах — WARN
   `delivery snapshot retention sweep failed`. Обычно самоуход после восстановления
   worker; счётчик виден на панели «Snapshot build / GC».

## Запрещено

Руками менять строки delivery_snapshot/delivery_ack (append-only, объяснимость
поставок); «ускорять» GC прямыми DELETE.

## Evidence

Вывод status API затронутых подписок; списки BUILDING/RECLAIMED; переписка с владельцем
подписки; время STALE→FRESH.
