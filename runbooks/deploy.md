# Деплой / первый запуск

**Предусловия:** docker + node на хосте; репозиторий на проверенном коммите
(`git rev-parse HEAD` согласован с владельцем); go/no-go чеклист (README §6) пройден
(для первого запуска пункты о бэкапе неприменимы).

## Первый запуск (пустой хост)

1. Секреты (единожды):
   ```
   node tools/staging.mjs gen-secrets
   node tools/backup.mjs gen-passphrase
   node tools/ops.mjs ensure-secrets
   ```
   Затем: заменить содержимое `~/.datapulse/alert-webhook-url` на реальный секретный URL;
   задать `DATAPULSE_BACKUP_TARGET_DIR` (off-host каталог); передать владельцу копии
   passphrase и staging.env в секретную кастодию.

2. Продуктовый стек:
   ```
   node tools/staging.mjs up
   ```
   **Ожидается:** сборка образов, `все сервисы healthy`, строка
   `staging is up. Keycloak: http://localhost:8081 | App/UI: http://localhost:8080 ...`.
   На пустом томе БД миграции V0001..последняя применяются автоматически (initdb).

3. Observability:
   ```
   node tools/ops.mjs up
   ```
   **Ожидается:** `ops overlay is up. Prometheus ... Alertmanager ... Grafana ...`.

4. Пост-проверки: выполнить [routine-health-check.md](routine-health-check.md) целиком;
   убедиться, что в Prometheus `up{job="datapulse-app"} == 1`.

5. Первый бэкап немедленно:
   ```
   node tools/backup.mjs run
   node tools/backup.mjs verify <путь из вывода run>
   ```

6. Настроить ежечасный бэкап (пример cron):
   ```
   0 * * * * cd /path/to/datapulse && DATAPULSE_BACKUP_TARGET_DIR=/mnt/offhost/datapulse node tools/backup.mjs run >> ~/.datapulse/backup-cron.log 2>&1
   ```

## Повторный деплой той же версии

`node tools/staging.mjs up` идемпотентен: пересоберёт образы и перезапустит только
изменившиеся сервисы. Для смены ВЕРСИИ кода — [upgrade.md](upgrade.md), не этот runbook.

## Условия прерывания

- `compose up did not become healthy` → НЕ повторять вслепую: `node tools/staging.mjs logs`
  → определить сервис → соответствующий incident-runbook; для первого запуска допустим
  полный сброс `node tools/staging.mjs reset --yes` (НА ПУСТОМ хосте — данных ещё нет).
- Любая ошибка на шаге секретов → остановиться: без полного набора секретов стек
  неработоспособен и невосстановим.

## Evidence

Сохранить вывод `staging.mjs up`, `git rev-parse HEAD`, `docker images --digests | grep datapulse`.
