# Ежедневная проверка здоровья

**Предусловия:** стек и ops-оверлей запущены; выполняется из корня репозитория.

## Шаги

1. Состояние контейнеров:
   ```
   node tools/staging.mjs status
   node tools/ops.mjs status
   ```
   **Ожидается:** все сервисы `Up ... (healthy)` (у `web`, `grafana`, `node-exporter`
   healthcheck нет — просто `Up`). Рестарты (`Restarting`) — инцидент.

2. Дашборд: открыть http://127.0.0.1:3000 → «DataPulse Operations».
   **Ожидается:** верхняя строка вся зелёная (API scrapeable, Worker healthy, Database up,
   Keycloak up), Firing alerts = 0, Dead-lettered = 0; backlog у нуля и не растёт;
   Delivery states без stale/failed; Backup age < 3900 s; диски > 20 % free.

3. Firing-алерты напрямую (если Grafana недоступна):
   ```
   curl -s "http://127.0.0.1:9090/api/v1/query?query=ALERTS{alertstate=\"firing\"}"
   ```
   **Ожидается:** пустой `result`. Иначе — соответствующий incident-runbook.

4. Health приложения (изнутри контейнера — actuator не публикуется на хост):
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec application wget -qO- http://127.0.0.1:8080/actuator/health/readiness
   ```
   **Ожидается:** `{"status":"UP"}`.

5. Свежесть бэкапа: `node tools/backup.mjs list` — верхний с меткой не старше 1 часа.

## Условия прерывания / эскалации

Любой пункт не в ожидаемом состоянии → перейти к соответствующему incident-runbook;
критические алерты — уведомить владельца по правилам severity (README §5).

## Evidence

При отклонении — снять сбор evidence (README §7) ДО каких-либо restart.
