# Аудит 2026-08-15 — разбор и план ремедиации

Статус: документ зафиксирован для владельца; работа идёт по волнам.
Аудит (две части: продукт/архитектура/код/тесты и доставка/операции) снят с
дерева ДО завершения W1/W2′/W3′ — часть утверждений устарела. Ниже —
подтверждённые факты на текущем дереве, устаревшие пункты и приоритеты.

## 1. Что подтверждено на текущем коде

1. GoldenHandler собирает golden из СЫРЫХ значений:
   `GoldenHandler.java:81` — `member.originalPayload()` в MemberFact,
   `:91` — `normalizedPayload()` только для quality-проверок. Survivorship
   может выбрать значение, которое не матчилось/не проверялось.
2. Обёртка-классификатор:
   `DeliveryPushHandler.java:73`, `ConnectorPullHandler.java:103-110`
   заворачивают транспортные сбои в `ConnectorConfigurationException`;
   `PipelineFailureClassifier.classify` матчит `ConnectorConfigurationException`
   как EVENT раньше, чем доходит до `IOException` (INFRASTRUCTURE). Падение
   удалённого транспорта сжигает бюджет события.
3. Публикация молча «успешна» без конфигурации:
   `PublicationHandler.handle` — пустой `webhook-urls` → `DELIVERED`
   (нарушение TARGET-DOD §2.8 «молчание ≠ успех»).
4. Один поток планировщика: три `@Scheduled` (PipelineWorker, ConnectorScheduler,
   DeliveryPushScheduler), `spring.task.scheduling.pool.size` не задан.
5. Фронт: 0 unit/component-тестов, 0 линтера/форматтера; `OnboardingScreen.tsx`
   1689 строк; payload-типы рукописные в `api-types.ts`, parity с OpenAPI
   не гейтится; единый бандл без lazy-loading; нет refresh-токена.
6. Пирамида тестов перевёрнута: 206 JVM-тестов + 0 интеграционных + ~33k строк
   `.mjs`-гейтов; SQL-ядро (24k строк) тестируется только зондами/e2e.
7. Дублирование инструментов: api() реализована многократно, sleep-хелперы,
   token-fetch — по копиям; общая библиотека есть, но не используется.
8. Рабочее дерево: 99 коммитов не запушены, ~177 незакоммиченных файлов,
   V0045–V0071 существуют только локально. Бэкап кода = домашний NAS.

## 2. Устаревшие пункты аудита (на текущем дереве)

- «Конструктора домена нет, модель — сырой JSON» — закрыто W3′
  (`frontend/src/features/policy/PolicyScreen.tsx`, `#/policy`, acceptance 13/13).
- «Профилирования нет» — закрыто W2′ (`ColumnProfiler`, V0066, acceptance 12/12).
- «Рыночный 1.0 (W1–W7) не начинался» — W1/W2′/W3′ завершены и READY FOR
  REVIEW, полный full-gate зелёный; W7 в работе (V0069–V0071: redirect-карта,
  иерархия с запретом циклов в БД, archive guard, delivery-обогащение).
- Число миграций: 71 (V0001–V0071), не 68; новых локальных — V0045–V0071.

## 3. Приоритеты (предложение)

### A. Немедленно (защита работы + подтверждённые баги)

1. Бэкап/пуш: зафиксировать рабочее дерево в локальный коммит, поднять
   второй remote/бэкап. Требует owner-авторизации (AGENTS.md: NAS push —
   только с явного разрешения владельца).
2. GoldenHandler: использовать normalizedPayload в MemberFact + честный
   verified (не захардкоженный false). Negative-проба: значение из источника
   с нормализацией (телефон) приходит в golden в канонической форме.
3. Классификатор: `ConnectorConfigurationException` должен классифицироваться
   по причине (пробросить IOException/инфраструктурную причину), а не по
   обёртке; negative: S3/SFTP-сбой не сжигает event-бюджет.
4. `spring.task.scheduling.pool.size` (например 3) или разнесение tick'ов;
   метрика, что tick'и не накладываются.

### B. Сразу после W7 (перед релизным проходом R1.0)

5. N+1: batch-запросы для activeMembers/latestSourceVersion/publishedModel
   на горячих путях (golden, connector pull, ingestion chunk).
6. Публикация: пустая конфигурация webhook'ов — НЕ DELIVERED: либо
   деградировать в явный unconfigured-статус с алертом, либо fail-loud
   на старте при включённом delivery.
7. Фронт-долг: общий Table-компонент, разрезка OnboardingScreen,
   parity api-types ↔ OpenAPI, vitest+eslint в gate, refresh-токен.
8. Testcontainers-слой: 20–30 интеграционных тестов на read-порты и
   ключевые mdm_api-функции (быстрая JVM-петля вместо минутных зондов).
9. Дедупликация tools/ в общую библиотеку.

### C. Owner-решения (блокируют без владельца)

- Второй remote / push / бэкап-политика.
- Лицензия Community и публичный CI (GitHub) — контур из 07.
- Живые продуктовые сессии с data steward'ами (UAT) — самый большой
  рыночный риск; агентские приёмки не заменяют людей.
- Разрезка PROJECT_STATUS.md на статус-борд и архив доказательств.

## 4. Как это стыкуется с W7

W7 продолжается по goal-промпту `docs/GOAL-R1-W7.md` до READY FOR REVIEW.
Пункты A2–A4 — ремедиация Core/connector'ов, не входят в scope W7; предложение:
после W7 оформить их одной волной «R1.0-remediation» с собственными
negative-пробами и полным full-gate. Пункты B5–B9 — отдельные волны/задачи
по приоритету владельца.
