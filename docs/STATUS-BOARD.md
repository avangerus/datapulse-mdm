# DataPulse — статус-борд

Живой статус итераций; исторические доказательства и run-рецепты остаются в
`PROJECT_STATUS.md` (архив). Правило: этот файл — краткая правда «где мы»,
архив — «чем доказано».

## Текущая координата

PROD — автономный путь к production-ready 1.0 + ядро 2.0 (goal:
`docs/GOAL-PROD-2.0.md`).

| Фаза | Статус | Ключевое доказательство |
|---|---|---|
| P0 Ремедиация | READY FOR REVIEW | full-gate 856s (run 4ef59478-…) |
| P1 Пакеты Reference + Counterparty | READY FOR REVIEW | w7 9/9 + UI 2/2; r1-counterparty 10/10; full-gate 851s (run 1f71ddd4-…) |
| P2 Writeback W4′ | ADR готов, ждёт owner-решения | `docs/architecture/adr/W4-WRITEBACK-COMMUNITY.md` |
| P3 Релизная обвязка | в работе | ADR лицензии/контура, upgrade-rehearsal PASS (no-op) |
| P4 W5 векторный матчинг | READY FOR REVIEW (proposed-стек) | w5-semantic-recall 5/5; default-стек ждёт owner-решения по pgvector-образу (T24) |
| P5 Фронт/инструменты | не начата | — |

## Волны продукта

| Волна | Статус |
|---|---|
| W1 Типы v2/теги/number | READY FOR REVIEW |
| W2′ Коннекторы/профилирование | READY FOR REVIEW |
| W3′ Mastering Policy + конструктор | READY FOR REVIEW |
| W7 Структуры справочников | READY FOR REVIEW |
| W4′ Writeback | ADR + owner-решение |
| W5 Векторный матчинг | P4 READY FOR REVIEW (proposed) |

## Owner-решения (ожидают владельца)

1. W4′ writeback: включить/путь/отложить — рекомендация staging-таблица
   (`adr/W4-WRITEBACK-COMMUNITY.md`).
2. Лицензия Community: Apache-2.0 (рекомендация) vs AGPL-3.0
   (`adr/P3-LICENSE-AND-RELEASE-CONTOUR.md`).
3. Приёмка W1/W2′/W3′/W7 (все READY FOR REVIEW).
4. NAS push / второй remote / публичный CI — owner-контур.
5. Подтверждение NFR-целей; T27 (одноглазый маршрут кодовых списков);
   удалённый LLM-ассистент.

Подробности — в `docs/R1.0-PLAN.md` и архиве `PROJECT_STATUS.md`.
