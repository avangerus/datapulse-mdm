# Инцидент: Keycloak недоступен (DataPulseKeycloakDown, critical)

Сигнал: `datapulse_dependency_up{dependency="keycloak"} == 0`. Эффект: новые входы и
обновление токенов невозможны; уже выданные токены могут работать до истечения (~30 мин);
API и данные при этом здоровы (сигналы database/app остаются зелёными — это ключевое
отличие от [incident-app-down.md](incident-app-down.md)).

## Диагностика

1. `node tools/staging.mjs status` — состояние `keycloak` и `keycloak-db`.
2. `node tools/staging.mjs logs keycloak`:
   - не может подключиться к своей БД → сначала `keycloak-db` (лечится как
     [incident-db-outage.md](incident-db-outage.md), сервис `keycloak-db`);
   - ошибка импорта realm при старте — обычно после ручной правки
     `deploy/staging/.rendered/**` — пересоздать рендер: `node tools/staging.mjs up`
     (перерендерит realm из шаблона и секретов).
3. Запуск/перезапуск:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml start keycloak
   ```
   (или `restart keycloak`). Healthcheck Keycloak долгий — до 2-3 минут до healthy.

## ВАЖНО — identity as code

Ad-hoc правки через Keycloak Admin UI ЗАПРЕЩЕНЫ operating model: вся identity-конфигурация
воспроизводится из `deploy/staging/keycloak/datapulse-realm.template.json` + секретов.
Всё, что внесено руками в Admin UI, будет ПОТЕРЯНО при восстановлении и не считается
частью системы. Изменения identity — только через шаблон (изменение кода → upgrade).

## Пост-проверки

`DataPulseKeycloakDown` RESOLVED; реальный вход пользователя в UI; получение токена
сервисным клиентом (любой существующий потребитель delivery).

## Evidence

Логи keycloak/keycloak-db; длительность недоступности входов; подтверждение, что
Admin UI не использовался для правок.
