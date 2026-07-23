# Инцидент: исчерпание пула БД (DataPulsePoolExhausted / *Sustained)

Сигнал: `increase(datapulse_db_pool_exhausted_total[5m]) > 0`. Пользователи получают
HTTP 503 «Service temporarily unavailable» (НЕ 422 — 503 всегда означает насыщение
инфраструктуры, повторить позже безопасно). Ключевой дифференциал: dependency-сигналы
БД остаются зелёными — база жива, заняты все соединения пула.

## Диагностика

1. Какой пул: метка `pool` метрики (`runtime` — HTTP-запросы, 8 соединений;
   `worker` — pipeline, 4 соединения). Панель «DB pool connections»: available у нуля.
2. Что держит соединения:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec -T database psql -U postgres -d datapulse -c "SELECT pid, usename, state, wait_event_type, now()-xact_start AS xact_age, left(query,90) FROM pg_stat_activity WHERE datname='datapulse' AND state <> 'idle' ORDER BY xact_start;"
   ```
   - долгие `wait_event_type = Lock` — кто-то держит блокировку: найти корневой pid
     (обычно ручная psql-сессия или зависшая транзакция) и завершить ЕГО:
     ```
     ... psql -U postgres -d datapulse -c "SELECT pg_terminate_backend(<pid-держателя>);"
     ```
   - равномерно активные короткие запросы — реальная перегрузка трафиком: это capacity-
     вопрос к владельцу (пул расширяется env-переменными `DB_POOL_SIZE`/`DB_WORKER_POOL_SIZE`
     + `node tools/staging.mjs up`, НО только по решению владельца — пилот имеет
     принятый capacity envelope).
3. Самоочистка: после снятия причины заблокированные запросы завершаются, счётчик
   перестаёт расти, алерт гаснет через ~5 минут окна.

## Abort-условия

`pg_terminate_backend` ТОЛЬКО для явно постороннего/зависшего держателя блокировки;
никогда — для процессов приложения массово (это уронит запросы пользователей).

## Пост-проверки

503 прекратились (спот-запрос в UI/API); `available` пулов вернулись к норме;
`DataPulsePoolExhausted` RESOLVED.

## Evidence

Вывод pg_stat_activity ДО вмешательства; pid и запрос держателя; значения counters
до/после; количество 503 за окно (панель HTTP rate by status).
