# HLD — DataPulse

Статус: описание архитектуры публичного snapshot на 2026-08-26. Документ
описывает фактический default-контур и отдельно отмечает условные и proposed
возможности. Он не является сертификатом production readiness и не заменяет
машинные контракты, миграции или исполняемые gates.

## 1. Назначение и границы

DataPulse — metadata-driven master-data management (MDM) для нескольких
предметных областей. Система принимает факты из источников, сохраняет их
происхождение, нормализует данные по опубликованной модели, строит Golden
Records, показывает неоднозначности steward-у и отдаёт потребителям только
явно опубликованные данные.

Публичная граница решения состоит из:

- одного Spring Boot application, который совмещает REST API, pipeline workers
  и in-process schedulers;
- PostgreSQL, где хранятся данные, audit/outbox и DB-инварианты доступа;
- web-контейнера с frontend и reverse proxy;
- коннекторов источников и каналов доставки, подключаемых из application;
- OpenAPI/AsyncAPI, миграций, frontend и acceptance/gate-инструментов.

Идентификация пользователей и сервисов выполняется внешним OIDC provider,
адрес которого задаётся deployment-конфигурацией. Источники и потребители
данных находятся за пределами системы. Внутренние прототипы и landing-page
материалы не являются частью публичного source tree.

## 2. Контекст системы

```mermaid
flowchart LR
    SRC[ERP / CRM / billing\nJDBC, REST, files] --> CONN[Connector transports]
    CONN --> DP[DataPulse application]
    IDP[External OIDC provider] --> DP
    USER[Data steward / model designer / operator] --> WEB[Frontend + nginx]
    WEB --> DP
    DP --> DB[(PostgreSQL)]
    DP --> CONS[Consumer-owned replica\nREST snapshot / push channel]
    DP --> OBS[Metrics, health, audit]
```

Роли на человеческой границе различаются по назначению:

| Роль | Ответственность в snapshot |
|---|---|
| Model designer | Модели сущностей, source systems, mappings, mastering policy |
| Data editor / steward | Match cases, change requests, overrides, quality и lifecycle |
| Integration service | Загрузка source facts и запуск connector pull |
| Platform operator | Наблюдение pipeline и redrive/quarantine в пределах DB-биндинга |
| Consumer | Работа только со своей tenant-bound подпиской и опубликованным snapshot |

## 3. Логические компоненты

```mermaid
flowchart TD
    subgraph DOMAIN[Domain modules: чистая JVM-логика]
        K[kernel]
        CP[control-plane\nmodels, mappings, policy]
        SD[source-data\nnormalization, profiling]
        ID[identity\nblocking, scoring, recall]
        MD[master-data\ngolden, quality, structures]
        GOV[governance\napprovals, lifecycle, SoD]
        DEL[delivery\nconsumers, projections, snapshots]
    end
    subgraph CAP[Capability modules]
        CON[connectors\nformats and transports]
        INT[integrations\nnetwork providers and embeddings]
    end
    PERSIST[persistence\nports + JDBC implementations]
    APP[application\nSpring Boot composition root]
    UI[frontend\nplatform → shared → features]
    DB[(PostgreSQL)]

    K --> CP --> SD --> ID --> MD --> GOV
    CP --> DEL
    MD --> DEL
    CON --> APP
    INT --> APP
    PERSIST --> APP
    UI --> APP
    APP --> DB
```

Границы модулей проверяются `architecture/modules.json`. SQL и сетевые
клиенты ограничены capability-модулями; доменные модули видят persistence
только через порты. `application` — единственная точка сборки Spring beans,
REST-контроллеров и фоновых обработчиков.

| Область | Роль |
|---|---|
| `kernel` | `TenantId`, command context и базовые value types |
| `control-plane` | Модели, типы, source configuration, mappings, mastering policy |
| `source-data` | Ingestion-контракт, нормализация, checksum, profiling |
| `identity` | Blocking keys, deterministic scoring и optional semantic recall |
| `master-data` | Golden versions, survivorship, quality, overrides, structures |
| `governance` | Lifecycle, approvals, change requests и SoD-переходы |
| `delivery` | Consumers, subscriptions, projections, snapshots, ack и freshness |
| `persistence` | Tenant/runtime и worker DB-пулы, ports, JDBC calls |
| `connectors` / `integrations` | Форматы, transport adapters, webhook/embedding providers |
| `application` | REST, services, schedulers, workers, configuration и error mapping |

## 4. Сквозной поток данных

```mermaid
sequenceDiagram
    participant S as Source
    participant C as Connector
    participant I as Ingestion
    participant M as Matching
    participant G as Golden
    participant ST as Stewardship
    participant P as Publication
    participant D as Delivery
    participant R as Consumer replica

    S->>C: pull, file или REST response
    C->>I: mapped chunks по ingestion-контракту
    I->>I: normalization + canonical checksum
    I->>M: source fact + outbox event
    M->>M: blocking/scoring/optional local recall
    alt уверенное решение
        M->>G: membership decision с rule/policy versions
    else неоднозначность
        M->>ST: match case с объяснением
        ST->>G: merge/reject или approved change
    end
    G->>P: golden version и publication ledger
    P->>D: опубликованный набор для подписки
    D->>R: snapshot/части или managed push
    R->>D: ack/status
```

Для connector pull дельта по checksum вычисляется до записи новой source
версии; полный срез дополнительно формирует manifest присутствия. Отсутствие
строки в новом срезе — сигнал политики отсутствия, а не безусловное удаление.
Общий REST ingestion сохраняет идемпотентность команды, но HLD не обещает ему
тот же channel-independent content-deduplication, что и connector pull.

## 5. Deployment и trust boundaries

Default `deploy/compose.yaml` содержит три логических сервиса:

1. `database` — PostgreSQL с read-only mount миграций и отдельными DB-ролями;
2. `application` — backend с REST, workers и schedulers;
3. `web` — статический frontend и nginx reverse proxy для `/api/`.

`deploy/compose.connector.yaml` и `deploy/compose.push.yaml` добавляют
throwaway source/consumer services для acceptance-проверок. Они не являются
обязательной production-топологией. Базовый deployment требует внешний OIDC
provider через `OIDC_ISSUER_URI`; наличие Keycloak template в staging-каталоге
не означает, что Keycloak входит в default bundle.

| Граница | Правило |
|---|---|
| OIDC → application | JWT обязан содержать UUID tenant claim; capability и роли дополнительно проверяются backend/DB |
| HTTP → application | Корреляция, actor и tenant превращаются в `CommandContext`; ошибки возвращаются как Problem |
| application runtime → DB | `app_runtime` работает tenant-bound; transaction устанавливает tenant/actor до чтения RLS-таблиц |
| worker → DB | `app_worker` используется для global claim/expire и ограниченного worker-контракта; пул не смешивается с runtime |
| application → source/consumer | Сетевые adapters получают только конфигурацию и `secretRef`; значение секрета разрешается вне БД и репозитория |
| DataPulse → consumer | Внешний потребитель видит только собственную подписку и явно построенный snapshot/projection |

PostgreSQL — держатель инвариантов tenant isolation, identity binding, SoD,
идемпотентности, audit и outbox. Tenant-таблицы используют forced RLS; мутации
проходят через проверяемые DB-функции. Приложение является вычислительным
авторитетом для нормализации, canonical checksum, profiling и scoring.

## 6. Реализовано, условно и proposed

Статус capability определяется по default build, текущим миграциям и
опубликованному контракту, а не по наличию будущего design-документа.

| Статус | В snapshot |
|---|---|
| `implemented/default` | Core ingestion/pipeline, REST/UI, source connector pull (JDBC, REST, SFTP, S3, SMB), profiling/mapping, mastering policy API, structures, delivery snapshots/ack и managed push channels |
| `implemented/default` | Миграции default-контура до V0071, outbox/audit, DB RLS, два пула, health/metrics и quality-gate |
| `conditional` | Локальный deterministic n-gram recall через embedding port; включение semantic/pgvector overlay требует отдельной конфигурации и proposed-артефактов |
| `proposed/planned` | Прямой writeback в системы-источники, внешний broker topology, v2 public entity-model contract, HA/multi-region и performance guarantee уровня 1M |

В частности, managed push в consumer-owned replica или файл не следует
называть writeback в source. AsyncAPI в репозитории описывает внутренние
pipeline/outbox events и не задаёт broker/server binding; внешняя delivery
совместимость опирается на OpenAPI delivery endpoints и snapshot semantics.

## 7. Нефункциональные принципы

- Все решения, меняющие данные, tenant-scoped, идемпотентны и коррелированы с
  actor/request/event.
- Source facts и история решений append-only; provenance и версия policy должны
  оставаться доступными для объяснения результата.
- Pipeline bounded: claim → handler → attempt/ack; ошибка классифицируется,
  повторяется по бюджету и затем попадает в quarantine/redrive контур.
- Секреты, реальные endpoint values и credentials поставляются deployment-ом;
  в репозитории находятся только шаблоны вроде `deploy/.env.example`.
- Full runtime certification требует `tools/full-gate.mjs` с receipt; один
  structural quality-gate подтверждает только перечисленные им свойства.

## 8. Источники истины

- Модульные границы: [`architecture/modules.json`](../../architecture/modules.json)
- Машинные API-контракты: [`contracts/openapi/mdm.v1.json`](../../contracts/openapi/mdm.v1.json)
  и [`contracts/asyncapi/mdm-events.v1.json`](../../contracts/asyncapi/mdm-events.v1.json)
- Инварианты и схема: [`database/migrations/`](../../database/migrations/)
- Сквозные архитектурные решения: [`00-OVERVIEW.md`](00-OVERVIEW.md) и
  [`adr/README.md`](adr/README.md)
- Deployment: [`deploy/compose.yaml`](../../deploy/compose.yaml)
