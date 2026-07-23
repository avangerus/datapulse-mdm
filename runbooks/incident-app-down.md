# Инцидент: приложение недоступно (DataPulseAppDown, critical)

Сигнал: `up{job="datapulse-app"} == 0`; пользователи видят ошибки UI/API.

## Диагностика (по порядку, останавливаться на первом совпадении)

1. Контейнеры: `node tools/staging.mjs status`
   - `application` НЕ `Up` или `Restarting` → шаг 2.
   - `application` healthy, но prometheus его не скрейпит → проверить сам оверлей:
     `node tools/ops.mjs status`; prometheus нездоров → `node tools/ops.mjs down && node tools/ops.mjs up`
     (продукт не затрагивается).
2. Логи: `node tools/staging.mjs logs application` (Ctrl+C после просмотра).
   Это JSON-строки; искать `log.level":"ERROR"`. Типовые причины:
   - БД недоступна → [incident-db-outage.md](incident-db-outage.md);
   - OOM/убийство контейнера (`exit code 137` в `docker inspect`) → шаг 3;
   - ошибка конфигурации после upgrade → [rollback.md](rollback.md).
3. Перезапуск одного сервиса (после снятия evidence!):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml restart application
   ```
   **Ожидается:** healthy в течение ~2 минут, `up == 1`, алерт RESOLVED.
4. Не помогло → полный цикл: `node tools/staging.mjs down && node tools/staging.mjs up`
   (данные в томах сохраняются).
5. Не помогло и после этого → возможно повреждение данных/томов →
   [recovery-same-host.md](recovery-same-host.md) (только с go/no-go владельца).

## Abort-условия

Перед шагами 3-4 evidence обязателен (README §7): рестарт уничтожает состояние процесса.
Шаг 5 — только владелец.

## Пост-проверки

[routine-health-check.md](routine-health-check.md); подтвердить RESOLVED алерта;
пользовательский вход.

## Evidence

Логи application/database, `docker inspect application` (State/OOMKilled/ExitCode),
временная шкала алертов, requestId примеров пользовательских ошибок.
