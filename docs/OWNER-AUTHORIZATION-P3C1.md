# Запрос авторизации владельца — закрытие P3-C1 (connector-rich прототип)

Статус: READY FOR REVIEW. Исполнитель не объявляет работу принятой; нужны два
явных решения владельца, после которых остаётся только owner-acceptance.
Основание: вердикт Hoare (APPROVE-WITH-CONDITIONS) и `docs/PROTOTYPE-DOD.md` §7.2.

**Итог: владелец принял предложения A и B (и финальный acceptance). Бандл
установлен, full-gate перепинован и пройден зелёным (ALL QUALITY GATES PASSED,
774s, включая обязательные стадии connector-pg и delivery-push).**

## Что уже доказано (живые прогоны на финальном дереве)

| Доказательство | Результат |
|---|---|
| `tools/connector-pg-acceptance.mjs` | 36/36 PASS |
| `tools/delivery-push-acceptance.mjs` | 27/27 PASS |
| `tools/connector-ui-acceptance.mjs` (браузерный JDBC-мастер) | 9/9 PASS |
| `tools/staging-onboarding-acceptance.mjs` (браузерный CSV-мастер) | 27/27 PASS |
| `tools/full-gate.mjs` | ALL QUALITY GATES PASSED, 580s, V0001–V0065 |
| `tools/quality-gate.mjs` | 28/28 PASS |
| Backend-тесты / frontend typecheck | PASS |

Независимые ревью: Codd — APPROVE (0 блокеров); Norman — находки устранены,
дизайн dry-run подтверждён; Hoare — APPROVE-WITH-CONDITIONS (см. ниже).

## Решение A — расширение публичного контракта (ADR-0017)

Подтвердить, что два добавленных маршрута являются новой версией контракта, а
не переписыванием замороженного:

- `POST /source-systems/{sourceSystemId}/objects/{sourceObjectId}/preview`
  (operationId `previewConnectorSourceObject`) — read-only dry-run.
- `POST /source-systems/{sourceSystemId}/objects/discover`
  (operationId `discoverSourceObjectColumnsWithConfig`) — discovery без
  сохранения паспорта.

Файл: `contracts/openapi/mdm.v1.json` (старые маршруты не изменены;
`frontend/src/generated/contracts.ts` перегенерирован; CONTRACT/GENERATED гейты
зелёные). Frozen-миграции V0001–V0063 не тронуты.

Варианты: принять как расширение версии, либо оформить proposed-бандл — как
скажете.

## Решение B — proposed-бандл гейтов (frozen runner)

Сейчас `tools/full-gate.mjs` не выполняет коннекторные acceptance, поэтому
токен «ALL QUALITY GATES PASSED» не защищает коннекторную поверхность.
Предлагаю:

1. Добавить child-proof стадии: `connector-pg`, `delivery-push` (и, по желанию,
   `connector-ui`) по образцу существующих стадий с HMAC-ресиптами.
2. Перепиновать frozen trust-root в `tools/full-gate-runner.mjs` на новый хеш.
3. Обновить `MANDATORY_STAGES` (tripwire) так, чтобы отсутствие этих стадий
   роняло полный гейт.

Это изменение frozen-артефакта и требует явной авторизации владельца.
После авторизации я выполню бандл и прогоню полный гейт заново.

**Выполнено:** connector-pg и delivery-push добавлены как обязательные
tripwire-стадии с HMAC-ресиптами и PASS-marker observation; runner
перепинован (`ca380e3f…`); proposed-бандл синхронизирован.

## Решение C — owner-acceptance

Принять статус READY FOR REVIEW как завершение цели P3-C1 — после A и B (или
если владелец сознательно решает закрыть цель без них).

**Принято владельцем.** Цель P3-C1 закрыта.
