# DataPulse — послойные принципы системы (вертикаль и горизонталь)

Статус: справочник для исполнителей. Что здесь написано — правило слоя,
нарушение которого краснит соответствующий gate или ревью. Совместим с
`docs/architecture/00-OVERVIEW.md`, `architecture/modules.json`, `CLAUDE.md` и
`docs/RELEASE-PLAN.md`. Картина движения к релизам — в разделе 4.

## 1. Карта слоёв

Снизу вверх (зависимости направлены вверх, стрелки — «разрешено знать»):

```text
Deploy/Ops (compose, staging, Prometheus, DR)
  ↑
Gates/Tools (quality-gate, full-gate trust-root, acceptance, probes)
  ↑
Contracts (OpenAPI/AsyncAPI, migrations checksums)     ← публичная граница
  ↑
Frontend (platform → shared → features)                ← человеческий слой
  ↑
Application (controllers, workers, services, config)   ← composition root
  ↑
Capability-модули (connectors, integrations)           ← сеть/транспорт
  ↑
Domain-модули (kernel, control-plane, source-data,
               identity, master-data, governance, delivery)
  ↑
Persistence (порты + JDBC-реализации, два пула)
  ↑
PostgreSQL (схемы mdm_*, SECURITY DEFINER, RLS)        ← держатель инвариантов
```

Правила движения: верхний слой не знает реализации нижнего (интерфейсы-порты);
домен не содержит SQL; БД не содержит бизнес-правил — только инварианты
доступа/целостности; сеть доступна только capability-модулям
(`architecture/modules.json` capability `network`).

## 2. Принципы по слоям

### 2.1 PostgreSQL — держатель инвариантов

- Вся мутация — через `SECURITY DEFINER` функции с фиксированным `search_path`;
  таблицы не пишутся напрямую.
- Каждая tenant-таблица: `ENABLE` + `FORCE ROW LEVEL SECURITY` и политика по
  `mdm_security.current_tenant()`; чужой tenant видит пусто/404 — fail-closed.
- Факты append-only (`reject_mutation` trigger); состояния, которым положено
  меняться (статусы, quarantine), меняются через функции с проверками.
- Идемпотентность: `begin_idempotent`/`finish_idempotent` по хешу запроса;
  тот же ключ + тело → тот же результат, другой тело → конфликт.
- Каждая мутация пишет `mdm_audit.audit_event` и `mdm_delivery.outbox_event`;
  SoD проверяется в функции, а не в токене.
- Права: `app_runtime` — только SELECT/EXECUTE tenant-скоупованных функций;
  `app_worker` — глобальные claim/expire; `app_admin` — роль-биндинги;
  секреты в БД не хранятся (только `secretRef`).
- Миграции только новые `V00NN+`; `checksums.json` frozen; апгрейд-пробы на
  чистый и populated инсталлы обязательны.

### 2.2 Persistence — порты без логики

- Домен видит только интерфейсы (`*Port`/`*Store`); реализация — один JDBC-класс
  на порт, без бизнес-ветвлений.
- Два пула: runtime (tenant-bound) и worker (cross-tenant claim/expire);
  пул никогда не пересекает назначение.
- Транзакция ставит GUC tenant/actor до первого запроса к RLS-таблицам;
  JSON кодируется одним кодеком (single authority).
- Ошибки БД не маскируются: они всплывают как `PersistenceException`, воркер
  их классифицирует (retryable/infrastructure/event) и уходит в quarantine.

### 2.3 Domain-модули — чистая логика в JVM

- `kernel`: value types, `TenantId`, `CommandContext`, ожидания версий — без
  внешних зависимостей.
- `control-plane`: модель/типы, source systems, mappings, активные версии,
  Mastering Policy (агрегат) — авторитет конфигурации.
- `source-data`: ingestion-контракт, нормализация, канонический checksum
  (вычислительный авторитет приложения), rejections, профилирование (W2′).
- `identity`: блокирующие ключи, признаки, скоринг, кластеры — решения со
  ссылкой на версию правила; векторный признак — лишь один из весов (W5).
- `master-data`: golden, survivorship, quality, overrides, структуры
  (ссылки/иерархия/кодовые списки — W7).
- `governance`: жизненный цикл, approvals, JSON patch, SoD-переходы.
- `delivery`: consumers, subscriptions, projections, snapshots, ack, freshness,
  quarantine; push и writeback — исполнители того же контракта.
- Зависимости только по `architecture/modules.json`; юнит-тесты в своём модуле;
  никаких сетевых вызовов и SQL в домене.

### 2.4 Connectors / Integrations — тонкий транспорт × формат

- Коннектор не имеет своего пути в БД: pull приземляется в ingestion, push
  исполняет готовый снапшот.
- Секреты: в конфиге только `secretRef`, значение резолвится из
  `DATAPULSE_CONNECTOR_SECRET_*`; в логи/API/аудит не попадает (negative-проба).
- Память и объём ограничены (размер ответа, число страниц, chunking);
  forward-only стриминг.
- Внешние библиотеки (JSch/MinIO/SMBJ/JDBC) — runtime-only и рефлексивно там,
  где это нужно для стабильности JPMS; capability `network` объявлена.
- Протоколы добавляются без правки ядра: один транспорт × один формат
  расширяет матрицу автоматически (ADR-0025).

### 2.5 Application — composition root

- Контроллеры тонкие: валидация → сервис → `CommandGateway`/порт; DTO без
  доменной логики; `@PreAuthorize("hasAuthority('SCOPE_...')")` на каждом
  маршруте; ошибки — Problem (RFC 7807) с человекочитаемым detail.
- Каждая мутация требует `Idempotency-Key` и `X-Correlation-Id`; корреляция
  живёт в MDC и аудите.
- Воркеры — потребители outbox (`connector-pull`, `delivery-push` и др.) с
  командным контекстом; отказ → ретраи по бюджету → quarantine → redrive.
- Планировщики: due-выборка в БД, идемпотентный ключ окна, без дублей.
- Конфигурация через `PersistenceConfig`/`IntegrationsConfig`; секреты через
  env, не в коде.

### 2.6 Frontend — человеческий слой

- Структура: `platform` (router/http/session/auth) → `shared` (ui-примитивы,
  api-types, i18n) → `features/*`; запрет импорта feature-в-feature (gate
  FRONTEND), HTTP только через platform (gate FRONTEND).
- Видимость кнопки = capability-проверка (scope/realm-role), граница всегда
  backend; нет кнопок, ведущих в 403.
- UUID/JSON/коды — только `TechnicalDetails`; даты, статусы, названия
  человекочитаемы; ошибки переведены (пустой 401/403 — «Нет прав…»).
- Состояния едины: `QueryView`/`EmptyState`/`MutationStatus`; формы — inline
  валидация; инлайн-стили только через утилиты/токены.
- Контракты генерируются из OpenAPI (`render-contracts.mjs`), руками не правятся.

### 2.7 Contracts — публичная граница

- OpenAPI/AsyncAPI — единственный источник операций/событий; GENERATED gate
  сверяет сгенерированный `contracts.ts`.
- Расширение контракта = новая версия/маршрут, не переписывание старого
  (ADR-0017); миграции аналогично — только новые V00NN.
- События outbox стабильны по имени/версии (`*.v1`); потребители толерантны
  к новым полям.

### 2.8 Gates/Tools — доверие как исполняемое поведение

- `quality-gate` — policy-as-code 28 гейтов, каждый с fail-loud/negative-пробой;
  секретная эвристика ловит литеральные креды.
- `full-gate`: минимальный frozen trust-root (пин runner по sha256) →
  runner-наблюдатель → child-proof стадии с HMAC-ресиптами и observed nonce →
  runtime-receipt верификация в quality-gate. Токен
  «ALL QUALITY GATES PASSED» эмитит только root.
- Acceptance-скрипты: композ-стек каждый раз свой, teardown в finally,
  PASS-маркер только после всех шагов, отрицательные пробы обязательны.
- Браузерные пробы: реальный Keycloak, проверки геометрии/консоли/сети/прав
  (`tools/ui-layout-audit.mjs`).

### 2.9 Deploy/Ops — одноузловое владение

- Pinned-образы, нет fallback-паролей; staging-секреты вне дерева
  (`~/.datapulse/staging.env`), жизненный цикл через `tools/staging.mjs`.
- Health: liveness не падает от зависимости, readiness — падает; Prometheus
  метрики и алерты с доказанной доставкой (fire → clear).
- Роли БД least-privilege; backup/DR — `tools/backup.mjs`/`restore.mjs` и
  `release-dr-gate`.

## 3. Горизонтальные сквозные заботы

| Забота | БД | Домен | Application | Frontend | Доказательство |
|---|---|---|---|---|---|
| Tenant isolation | RLS FORCE + GUC | TenantId в контексте | requestContexts.tenantOf | не рисует чужой контур | cross-tenant 404/403 пробы |
| SoD | проверка автора в функции | переходы с approvals | роли не дают обхода | кнопки по capability | self-approve отклоняется |
| Идемпотентность | begin/finish idem | ключи в CommandContext | Idempotency-Key | ключи стабильны в мастере | replay same id, diff body conflict |
| Аудит/Provenance | audit_event + immutable | источник/правило каждого значения | correlation в MDC | lineage человекочитаем | provenance в карточке |
| Секреты | только secretRef | нет секретов в value types | env-резолв | поля secretRef | negative-проба утечки |
| Наблюдаемость | outbox + статусы | run/push journals | метрики, freshness | свежесть/ошибки видны | alert fire→clear |
| Объяснимость ИИ | правило-версия в решениях | веса/признаки с версией | лимиты и превью | сухой прогон без мутаций | preview ноль записей |
| Контракты/версии | новые V00NN + checksums | v1/v2 маппинг | версии маршрутов | generated contracts | upgrade-пробы |

## 4. Вертикаль волн × горизонталь слоёв — движение к релизам

Вертикаль — полный срез волны через ВСЕ слои за одну поставку:
UI → API → domain → DB → контракты → гейты, с negative-пробой на каждом
горизонтальном пересечении. Недоделанный срез не «почти готов» — он красный.

| Волна (вертикаль) | Что строит по слоям | Готовность |
|---|---|---|
| W1 типы v2/теги | модель+API v2, миграция v1→v2, двойное чтение, UI-селекторы 5 классов, checksums, upgrade-пробы | R1.0 блокер |
| W2′ коннекторы+профиль | транспорты, профилировщик в source-data, UI профилей, дельта по содержимому, манифест среза, acceptance | R1.0 блокер |
| W3′ конструктор+политика | policy-агрегат в control-plane, функции версионирования, один экран политики, expert mode | R1.0 блокер |
| W7 структуры | ссылки/иерархия/кодовые списки в master-data, БД-ограничения циклов, UI деревья, publish | R1.0 блокер |
| W4′ writeback | порт в delivery, один референсный путь, dry-run+ack+echo-леджер, owner-решение | R1.0 (по решению) |
| W5 вектор | pgvector, признак в identity, pin embedding-модели, пересчёт по версии правила | R2.0 |
| W6 права/фильтры | RBAC на справочники, фильтры в подписках, UI-видимость | R1.x Enterprise |

## 5. Чек-лист готовности к R2.0 (артефакты, которые должны быть правдой)

До R1.0:

- [x] слои 2.1–2.9 зафиксированы и проверяются гейтами;
- [ ] W1, W2′, W3′, W7 сданы вертикалями с доказательствами;
- [ ] лицензия, NFR-цели, writeback-решение приняты владельцем;
- [ ] релизная обвязка: signed images, upgrade rehearsal, NAS push, чистый git-baseline.

До R2.0:

- [ ] W5 с управляемой сменой embedding-модели (закрывает последний пункт DoD набора);
- [ ] опциональный LLM-ассистент по решению владельца (локальный/удалённый с redaction);
- [ ] расширенный `ui-layout-audit` на все экраны и все роли (матрица §3.2 FRONTEND-CLEANUP);
- [ ] горизонтальная матрица §3 переведена в явные гейты/приёмки, а не прозу.
