# LLD — DataPulse

Статус: реализационная карта публичного snapshot на 2026-08-26. HLD отвечает
на вопрос «из чего состоит система», этот документ — «как компоненты вызывают
друг друга и где живут инварианты». Имена ниже привязаны к текущим пакетам и
файлам; proposed-части помечены явно.

## 1. Runtime composition

```text
DataPulseApplication
 ├─ REST controllers
 │   ├─ RequestContexts + MdcRequestFilter
 │   ├─ services + CommandGateway
 │   └─ ProblemDetailsHandler
 ├─ PersistenceConfig
 │   └─ PersistenceFactory
 │       ├─ app_runtime pool → tenant-scoped reads/mutations
 │       └─ app_worker pool  → claim/expire/worker operations
 ├─ IntegrationsConfig
 │   ├─ connector pull/push transports
 │   ├─ webhook publisher
 │   └─ embedding provider
 └─ scheduled workers
     ├─ PipelineWorker
     ├─ ConnectorScheduler
     └─ DeliveryPushScheduler
```

`DataPulseApplication` — Spring Boot composition root. `PersistenceConfig` не
содержит domain logic: он связывает persistence ports с JDBC implementation.
`IntegrationsConfig` связывает ортогональные transport adapters с портами.
Сетевой или DB-код не должен появляться в domain module.

## 2. Module dependency rule

Авторитетом является `architecture/modules.json`; сокращённая форма графа:

```mermaid
flowchart BT
    K[kernel]
    CP[control-plane]
    SD[source-data]
    ID[identity]
    MD[master-data]
    GOV[governance]
    DEL[delivery]
    P[persistence\ncapability: database]
    INT[integrations\ncapability: network]
    CON[connectors\ncapabilities: database, network]
    APP[application\ncomposition root]

    K --> CP
    K --> SD
    CP --> SD
    SD --> ID
    K --> ID
    CP --> ID
    ID --> MD
    SD --> MD
    CP --> MD
    MD --> GOV
    ID --> GOV
    CP --> GOV
    K --> DEL
    CP --> DEL
    MD --> DEL
    GOV --> P
    DEL --> P
    SD --> P
    ID --> P
    MD --> P
    CP --> P
    P --> APP
    INT --> APP
    CON --> APP
    GOV --> APP
    DEL --> APP
```

Читаемость направлена снизу вверх: домен не знает application и transport;
application знает domain API, persistence ports и capability adapters. Любое
новое сетевое подключение добавляется в capability-модуль и компонуется в
`application`, а не внедряется в handler домена.

## 3. HTTP command path

```mermaid
sequenceDiagram
    participant B as Browser/client
    participant W as nginx
    participant C as Controller
    participant X as RequestContexts
    participant S as Application service
    participant P as Persistence port
    participant DB as mdm_api / PostgreSQL

    B->>W: /api/v1 + Bearer JWT + correlation/idempotency headers
    W->>C: proxied request
    C->>X: tenant claim, subject, roles, correlation
    X-->>C: CommandContext(tenant, actor, request, correlation)
    C->>S: validated DTO + context
    S->>P: port method
    P->>DB: transaction: set tenant/actor, call DB function
    DB-->>P: accepted result / conflict / forbidden
    P-->>C: view or AcceptedCommand
    C-->>B: 2xx или RFC 7807 Problem
```

Правила command path:

- `RequestContexts` извлекает UUID из настроенного tenant claim и запрещает
  запрос без валидного tenant.
- Мутационные endpoint-ы требуют `Idempotency-Key` и `X-Correlation-Id`;
  correlation проходит через MDC, audit и outbox.
- `app_runtime` не получает глобальные worker-права. DB-функция, а не один
  только JWT, является последним источником authority для tenant, actor, роли и
  SoD.
- Ответ асинхронной мутации — `AcceptedCommand`/`202`, результат pipeline
  читается через ресурс, статус или delivery snapshot.
- `ProblemDetailsHandler` не раскрывает внутреннюю реализацию DB; диагностические
  идентификаторы остаются доступными для корреляции.

## 4. Connector pull implementation

Точка входа pull — `ConnectorScheduler` → DB due-query → idempotent
`connector.run.due.v1` → `PipelineWorker` → `ConnectorPullHandler`.

```mermaid
sequenceDiagram
    participant S as ConnectorScheduler
    participant DB as ConnectorSchedulerPort
    participant O as ConnectorSourceOpener
    participant T as Pull transport
    participant M as ConnectorRecordMapper
    participant I as IngestionService
    participant R as IngestionReadPort
    participant W as DB function/outbox

    S->>DB: listDue()
    DB-->>S: sourceObject + tenant + schedule
    S->>W: enqueue run with deterministic window key
    W-->>S: event queued
    Note over O,T: PipelineWorker claims connector event
    O->>T: connection config + secretRef
    T-->>O: forward-only PullResult
    O->>M: source rows
    M->>I: mapped payload + externalId
    I->>R: latestSourceVersions for chunk
    R-->>I: checksum comparison
    I->>W: load chunk + rejections + outbox
    I->>W: snapshot manifest + absence signal + run status
```

Реализованный transport набор включает JDBC pull, REST poll, SFTP/S3/SMB file
pull; row parsers поддерживают форматы, представленные в connector fixtures
(delimited, JSON/NDJSON и XLSX). `ConnectorSecrets` превращает `secretRef` в
имя environment variable `DATAPULSE_CONNECTOR_SECRET_*`; значение не входит в
transport config, API, audit или log.

`ConnectorPullHandler` выбирает active mapping, читает поток порциями,
вычисляет canonical checksum и одним чтением сравнивает последнюю source
версию для external IDs chunk-а. Неизменившиеся записи не создают новую
версию. Запуск фиксирует run status, manifest полного среза и сведения об
отсутствиях. Это поведение специфично для connector pull; generic REST
ingestion имеет командную idempotency, но не должен считаться автоматически
content-deduplicated.

## 5. Pipeline worker и failure semantics

`PipelineWorker.poll()` выполняет bounded tick и последовательно дренирует
consumer names:

```text
expire overdue overrides
reclaim delivery snapshots
matching → golden → publication
connector-pull → delivery-push
```

Каждый consumer получает события через outbox claim. Для события worker:

1. устанавливает MDC с `tenantId`, `correlationId`, `eventId` и consumer;
2. создаёт `CommandContext` через `WorkerCommandContexts`;
3. запускает handler;
4. записывает attempt/ack с claim id и failure class;
5. на ошибке применяет `PipelineFailureClassifier`, retry budget и quarantine;
6. очищает MDC даже при исключении.

Бизнес-эффект handler-а и его ACK — разные операции. Ошибка записи ACK
пропускается до scheduler fence и делает heartbeat failed, чтобы успешный
эффект не был ошибочно превращён в тихо потерянное событие. Повтор безопасен
за счёт DB idempotency и deterministic command keys.

## 6. Matching, Golden и governance

- `MatchingHandler` получает source version, строит blocking candidates и
  применяет deterministic scoring; local n-gram provider подключается через
  `EmbeddingProvider` и не требует отправки данных наружу.
- Candidate/decision связываются с версиями rules и mastering policy.
- Уверенное решение создаёт membership path; неоднозначность создаёт match
  case для steward-а с объяснением.
- `GoldenHandler` строит очередную Golden version, survivorship/provenance и
  quality outcome; исходные факты не переписываются.
- `governance` и соответствующие controllers обрабатывают lifecycle,
  change-request, approvals, overrides и SoD.
- `PublicationHandler` — отдельная стадия ledger/event. Она не тождественна
  внутреннему webhook notification и не тождественна consumer delivery.

Включение pgvector/ANN, внешний LLM или public v2 entity-model contract
отдельно не считается default capability этого snapshot.

## 7. Delivery path

```mermaid
sequenceDiagram
    participant A as DeliveryService/API
    participant D as Delivery persistence
    participant O as Outbox
    participant H as DeliveryPushHandler
    participant T as Consumer transport
    participant R as Consumer-owned target

    A->>D: register consumer/subscription
    A->>D: set allowlist projection
    A->>D: build snapshot
    D-->>A: snapshot READY / parts
    A->>D: consumer ACK (own subscription/actor)
    O-->>H: delivery.push.due.v1
    H->>D: read same READY snapshot
    H->>T: JDBC write or file SFTP/S3/SMB
    T->>R: data + optional manifest
    H->>D: append push attempt succeeded/failed
```

Delivery persistence owns consumer, subscription, projection, snapshot,
acknowledgement, freshness, retention and quarantine state. Projection is an
allowlist: a consumer cannot obtain arbitrary internal tables. Current managed
push handlers support JDBC consumer replica and file channels SFTP, S3 and SMB;
file delivery writes data and manifest as separate objects. This is delivery
to a consumer-owned target, not writeback into a source system.

## 8. Persistence layout and invariants

Концептуальная карта схем:

| Schema | Основные области |
|---|---|
| `mdm_security` | current tenant/actor, role bindings и security functions |
| `mdm_control` | models, source systems/objects, mappings, profiles, connectors, policy |
| `mdm_data` | source versions, golden versions, match/quality cases, structures |
| `mdm_audit` | append-only audit и publication ledger |
| `mdm_delivery` | outbox, consumers, subscriptions, projections, snapshots, ACK и push attempts |

Каждая tenant-scoped table получает `tenant_id`, `ENABLE/FORCE ROW LEVEL
SECURITY` и tenant policy. Исторические факты защищаются append-only trigger-ами;
переменяемые статусы меняются только проверяемой функцией. В одной транзакции
до первого tenant query устанавливаются tenant/actor GUC. Любая мутация должна
дать audit event и, если есть downstream processing, outbox event.

Миграции идут вперёд по `V00NN` и сверяются с
`database/migrations/checksums.json`. Существующие frozen migration/contract/gate
артефакты не переписываются обычным PR; расширение должно проходить предложенный
bundle и review.

## 9. Frontend и machine contracts

Frontend организован как `platform → shared → features`:

- `platform/http` — единственный HTTP слой, session/auth и router;
- `shared` — API types, UI primitives, selectors и presentation helpers;
- `features/*` — onboarding, models, policy, references, stewardship, pipeline,
  delivery и overview.

`contracts/openapi/mdm.v1.json` — machine source для REST API и generated
frontend types. Base URL — `/api/v1`; mutating resources используют accepted
command pattern, pagination и RFC 7807 Problem. `contracts/asyncapi` фиксирует
формат внутренних event envelopes; в snapshot нет обязательной внешней broker
топологии, поэтому этот файл не должен рекламироваться как ready-made public
event bus contract.

## 10. Extension checklist

Новый transport должен:

1. реализовать существующий transport port в `backend/connectors`;
2. ограничить сеть capability-модулем и покрыть формат/размер/ошибки тестами;
3. разрешать секрет только через `secretRef`;
4. приземлять pull в существующий ingestion или читать уже READY snapshot для
   delivery push;
5. добавить migration/config/acceptance evidence, если меняется контракт;
6. пройти module, contract, database, supply-chain и integration gates.

Новый public endpoint должен одновременно иметь controller/service/port,
OpenAPI operation, tenant/role/idempotency semantics, frontend call site (если
нужен UI), unit/acceptance evidence и обновлённую документацию.

## 11. Необещаемые свойства

Этот LLD не обещает high availability, multi-region deployment, внешний queue
broker, source writeback, неизменяемую совместимость с внутренним outbox или
performance/SLA для 1M записей. Эти направления остаются отдельными decisions
в существующем architecture/ADR-регистре.
