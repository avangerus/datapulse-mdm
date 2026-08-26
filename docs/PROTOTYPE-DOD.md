# DataPulse — полный DoD рабочего прототипа

Статус: проектный документ для текущей итерации «до рабочего прототипа
максимально». Читается вместе с `CLAUDE.md`, `TARGET-DOD.md`, `VISION.md`,
`docs/architecture/*`, `docs/architecture/adr/README.md` и
`docs/CONNECTOR-AND-AI-STRATEGY.md`.

## 1. Coordinate и текущий baseline

Coordinate: `P3-prototype` — вертикальный срез, который можно показать
заказчику уже сейчас на существующем коде, не дожидаясь полного рыночного 1.0.

Факты из репозитория (`PROJECT_STATUS.md`, git HEAD `2be273d`):

- Core построен и доказан: ingestion → matching → golden → stewardship →
  delivery, 44 миграции, executable gates.
- Реализованы вертикали: CSV source onboarding + mapping (`P3-I2`), рабочий
  контур data steward (`P3-I1`), Consumer Delivery V1 (`P3-I3`).
- UI — русскоязычное рабочее место: Обзор, Мастер-данные, Проверка дублей,
  Заявки, Качество, Источники, Операции, Публикации.
- Основные пробелы до рыночного 1.0: W1 типы v2, W2 pull-коннекторы/
  профилирование, W3 конструктор+Mastering Policy, W7 структуры, W4 writeback.
- Реализован первый JDBC-срез `P3-C1`: PostgreSQL pull через существующий
  ingestion-контракт, паспорт транспорта, append-only журнал прогонов,
  content-delta по каноническому checksum, ручной запуск и история в UI,
  `tools/connector-pg-acceptance.mjs` с живым acceptance.
- Добавлен второй готовый pull-путь `P3-C1`: SFTP/CSV (JSch-форк mwiede),
  тот же SPI `PullTransport`, scheduler и контракт; acceptance покрывает
  JDBC → SFTP/CSV → golden → content-delta → semantic recall.
- JDBC-путь расширен на MS SQL Server: тот же `jdbc-pull` паспорт, discovery,
  авто-маппинг и ingestion-контракт, acceptance на живом SQL Server 2022.
- Расширена матрица `P3-C1`: форматы CSV/TSV/XLSX/JSON/NDJSON работают на
  SFTP и новом S3-совместимом транспорте (MinIO SDK, рефлексивный вызов),
  миграции V0055–V0057, freshness покрывает все коннекторные типы.
- Реализован исходящий managed push `P3-C1`: канал доставки на подписке
  (jdbc-write в потребительские PostgreSQL/MS SQL реплики и файловые выгрузки
  SFTP/S3 с NDJSON/CSV + манифестом SHA-256), append-only журнал попыток,
  автоматический и ручной redrive, миграции V0058–V0059.
- Добавлены SMB/CIFS (CSV/XLSX) и универсальный REST poll (JSON, dotted
  arrayPath) как входные транспорты; XLSX-экспорт и SFTP-выгрузка доказаны
  в outbound acceptance; миграции V0060–V0063.
- Полный срез получил absence-политику: пропавшая из среза запись даёт
  append-only issue (никогда не авто-retire), возврат записи не плодит новых
  issue; отказ источника проходит путь run.failed → pipeline quarantine →
  redrive (V0064–V0065).
- Коннекторный мастер получил серверный dry-run: read-only preview первых
  строк с применением активного маппинга (ничего не пишет), кнопка в UI;
  acceptance доказывает truncated-preview и ноль созданных версий.
- Discovery в мастере не требует предварительно сохранённого паспорта:
  `POST /source-systems/{id}/objects/discover` принимает transportConfig в
  теле и ничего не сохраняет; UI использует этот путь для новых источников.
- Рабочее дерево содержит release-candidate delta и незакоммиченные файлы;
  canonical full-gate в прошлый раз был зелёным, но release-mode требует
  owner-решений и репина frozen-артефактов.

## 2. Выбранный прототипный вертикальный срез

Цель прототипа: показать главный путь продукта без единой строки
DataPulse-кода у интегратора и без выдуманных кнопок.

Сценарий A — интегратор подключает справочник контрагентов из CSV:

1. Интегратор с ролью `mdm:configure` открывает «Источники».
2. Создаёт источник «CSV / файл», загружает CSV локально в браузере.
3. Система распознаёт колонки и диалект, показывает preview и тип колонки.
4. Интегратор выбирает целевую опубликованную модель (`supplier` / контрагенты).
5. Сопоставляет колонки атрибутам, выбирает внешний ID, применяет
   преобразования и делает dry-run.
6. Активирует версию маппинга и запускает атомарную загрузку партии.
7. Партия проходит matching/golden; уверенные дубли объединяются,
   неоднозначности попадают в очередь стюарда.

Сценарий B — data steward разбирает исключения:

1. Открывает «Проверку дублей», видит очередь с объяснениями.
2. Открывает сравнение и принимает merge/reject по кейсу.
3. Открывает карточку мастер-записи, видит атрибуты, источники,
   историю/lineage и качество.
4. При необходимости создаёт заявку на изменение; второй актор утверждает.

Сценарий C — delivery-администратор публикует данные:

1. Регистрирует доверенную OAuth-идентичность потребителя.
2. Создаёт подписку на опубликованную модель с явным allowlist полей.
3. Видит состояние доставки: FRESH / STALE / FAILED и quarantine.

Сценарий D — оператор видит, что канал не молчит:

1. В «Операциях» видит pipeline quarantine и может redrive.
2. По метрикам/статусу доставки видит ошибки и свежесть.

## 3. In scope / Out of scope прототипа

In scope:

- существующий Core без изменения frozen-миграций и контрактов;
- CSV source onboarding, mapping, dry-run, атомарная загрузка;
- matching/golden/stewardship через реальные API;
- change request с SoD;
- Consumer Delivery V1: consumer, subscription, projection allowlist,
  snapshot/ack, freshness/status, quarantine;
- русскоязычный model-driven UI;
- запуск на локальном staging через существующие compose/tools.

Out of scope (не обещается в этом прототипе):

- W1 типы v2 и семантические теги;
- W2 pull-коннекторы JDBC/SFTP/SMB/XLSX/OData, push HTTP/файловый приёмник,
  профилирование, дельта по содержимому и манифест среза;
- W3 конструктор модели и единый экран Mastering Policy;
- W5 векторный матчинг;
- W6 пер-справочные права и фильтры;
- W7 ссылки, иерархии, кодовые списки;
- W4 writeback в источники;
- внешние PR/CI, релиз, подписанные образы, NAS push.

## 4. Постоянные продуктовые и safety-инварианты

Эти восемь инвариантов наследуются из `TARGET-DOD.md` §2 и действуют на
прототип без исключений:

1. Исходные факты неизменяемы; merge обратим; каждый атрибут golden-записи
   объясним: источник, правило, уверенность, ручная фиксация.
2. Tenant isolation fail-closed; внешние потребители не читают внутреннюю БД.
3. Мутации идемпотентны; SoD соблюдён; значимое действие оставляет аудит.
4. Frozen миграции и контракты не переписываются, только новые версии.
5. UUID/JSON/внутренние коды — не язык пользователя; известное выбирается,
   новое вводится по-человечески.
6. Полный quality gate зелёный; профильные ревью для изменений своего класса.
7. Где ложный PASS реалистичен — есть fail-loud/negative проверка.
8. Каждый канал наблюдаем; молчание канала не выглядит успехом.

Дополнительные frozen-инварианты из `CLAUDE.md` §7:

- DataPulse — metadata-driven multi-domain MDM, а не ETL/catalog/CRM/low-code
  БД.
- Provenance, quality, matching, change request, публикация и аудит — часть
  продукта.
- Административная настройка отделена от ежедневной stewardship-работы.
- Delivery-контракт — tenant-bound подписка на явно опубликованные данные;
  latest-read API и сырой webhook/outbox не являются delivery-контрактом.

## 5. Полный DoD рабочего прототипа

Каждый пункт — наблюдаемый критерий. Зелёный тест доказывает только то, что
он проверяет; UX, security и публичный контракт проверяются независимо.

### 5.1 Воспроизводимость окружения

- [ ] `deploy/compose.yaml` / `deploy/compose.staging.yaml` поднимают PostgreSQL,
      backend, frontend и Keycloak из pinned образов.
- [ ] `tools/staging.mjs up` приводит к health-состоянию, а `status` показывает
      все обязательные зависимости.
- [ ] Чистая БД применяет V0001–V0044 без ручных шагов.
- [ ] `tools/demo-seed.mjs` создаёт демо-модель и данные идемпотентно.

Evidence: `tools/staging-acceptance.mjs`, `tools/full-gate.mjs`, логи staging.

### 5.2 Сценарий A — CSV-онбординг

- [ ] Источник создаётся через UI без ручного ввода внутренних кодов.
- [ ] CSV распознаётся в браузере; диалект и колонки видны; файл не покидает
      браузер до загрузки.
- [ ] Маппинг сохраняется и активируется как версия; повторное действие
      идемпотентно на одном ключе.
- [ ] Загрузка партии атомарна: либо партия закрыта, либо ничего не записано.
- [ ] Rejected-строки записаны сервером как явные rejections; счётчики —
      серверно-авторитетные.
- [ ] Повторная загрузка того же содержимого не создаёт дубликатов за счёт
      канонического checksum.

Negative probes:

- [ ] Отправить пустой CSV / битый mapping → партия не создана и причина
      человекочитаема.
- [ ] Повторить загрузку с тем же idempotency key после обрыва сети → сервер
      не создал второй источник/объект/маппинг/партию.
- [ ] Загрузить CSV с невалидным payload без внешнего ID → строка отклонена,
      а не молча потеряна.

Evidence: `tools/demo-browser-acceptance.mjs` или `tools/staging-ui-acceptance.mjs`
с расширением на onboarding, backend unit tests `IngestionChecksumTest`,
`NumericProductionBindingTest`, `CommandGatewayTest`.

### 5.3 Сценарий B — stewardship

- [ ] Очередь дублей видна и фильтруется без ручного UUID.
- [ ] Сравнение пары показывает объяснение match-признаков.
- [ ] Merge/reject проходит только с корректной авторизацией; повторная
      команда идемпотентна.
- [ ] Карточка мастер-записи показывает значения, provenance/lineage, quality
      и историю версий.
- [ ] Change request не может быть утверждён автором; самоодобрение запрещено
      БД.

Negative probes:

- [ ] Повторный merge уже объединённого кейса не создаёт второй переход.
- [ ] Пользователь без stewardship-скоупа получает 403 на `/match-cases`.
- [ ] Попытка approve собственного change request завершается SoD-отказом.

Evidence: `tools/staging-acceptance.mjs` (SoD rejection), `tools/demo-browser-acceptance.mjs`,
`StewardshipSecurityTest`, `GoldenHandlerTest`, `LifecycleStateMachineTest`.

### 5.4 Сценарий C — Consumer Delivery V1

- [ ] Регистрация потребителя и подписки проходит по проверенной OAuth-идентичности.
- [ ] Подписка требует опубликованной human-operable модели; allowlist полей
      применяется к проекции.
- [ ] Снапшот создаётся, скачивается и ACK-ается reference consumer-ом.
- [ ] Статус доставки честно показывает FRESH/STALE/FAILED.
- [ ] Смена модели/проекции не теряет историю и сохраняет контроль версий.

Negative probes:

- [ ] Поле вне allowlist не появляется в снапшоте.
- [ ] Потребитель с чужим `iss/sub` не может читать подписку.
- [ ] Обрыв после частичной установки не переводит доставку в ложный FRESH;
      повторная установка догоняет без дублей/потерь.

Evidence: `tools/delivery-reference-consumer.mjs`,
`tools/delivery-reference-ack-recovery.mjs`, `tools/delivery-reference-faults.mjs`,
`tools/delivery-admin-inventory-acceptance.mjs`,
`tools/delivery-admin-ui-acceptance.mjs`.

### 5.5 Сценарий D — наблюдаемость

- [ ] Pipeline quarantine показывает событие и позволяет redrive.
- [ ] Delivery quarantine показывает удержанные мастер-записи и причину.
- [ ] Ops-метрики/статус доставки отражают свежесть и ошибки.

Negative probes:

- [ ] Остановленный/отказавший источник/потребитель не выглядит успешным;
      возраст или FAILED растёт.

Evidence: `tools/ops-observability-acceptance.mjs`,
`tools/quality-gate.mjs`, `tools/full-gate.mjs`.

### 5.6 Обязательные механические гейты

- [ ] Backend build и unit tests зелёные.
- [ ] Frontend typecheck и production build зелёные.
- [ ] Structural policy gates (`modules.json`, module-info) зелёные.
- [ ] Migration checksums и upgrade probe зелёные.
- [ ] Staging acceptance, browser acceptance и full-gate зелёные.
- [ ] Нет изменения frozen-артефактов без proposed-бандла.

Evidence: `tools/full-gate.mjs`, `tools/quality-gate.mjs`,
`tools/migration-checksum.mjs`, `tools/staging-acceptance.mjs`,
`tools/staging-ui-acceptance.mjs`.

## 6. Архитектурные решения прототипа

Полный журнал — `docs/architecture/adr/README.md`. Здесь — только те решения,
которые прототип обязан сохранять:

| ADR | Требование к прототипу |
|---|---|
| ADR-0001 | Инварианты доступа/целостности остаются в БД; вычислительная логика — в приложении. |
| ADR-0003 | CSV-источник проходит только через существующий ingestion-контракт. |
| ADR-0004 | Доставка остаётся managed consumer поверх подписка → проекция → снапшот → ack. |
| ADR-0017 | Не трогаем frozen миграции/контракты/checksums вне proposed-бандла. |
| ADR-0020 | UI не показывает UUID/JSON как основной язык; известное выбирается. |
| ADR-0024 | Внешние потребители не читают внутреннюю БД. |

Архитектура текущего Core:

- `kernel` — общие value types, canonical JSON, tenant id, idempotency context.
- `control-plane` — модели, source systems, mapping, Mastering Policy заготовка.
- `source-data` — source records, нормализация, ingestion contract.
- `identity` — matching engine, blocking keys, cluster validation.
- `master-data` — golden, survivorship, quality, overrides.
- `governance` — lifecycle, approvals, JSON patch.
- `delivery` — consumers, subscriptions, snapshots, ack, events.
- `persistence` — DB ports, SECURITY DEFINER функции, RLS.
- `integrations` — webhook/reachability ports.
- `application` — composition root, controllers, workers.

БД-схемы: `mdm_control`, `mdm_data`, `mdm_audit`, `mdm_delivery`,
`mdm_security` (см. `docs/architecture/00-OVERVIEW.md` §4).

## 7. Как прототип переходит к рыночному 1.0

Текущий прототип — это Core плюс вертикаль CSV. Остальные волны:

| Волна | Что добавляется | Статус |
|---|---|---|
| W1 | Типы v2, семантические теги, dual-read v1 | план |
| W2 | Pull/push коннекторы, профилирование, дельта+манифест | план |
| W3 | Конструктор модели и единый экран Mastering Policy | план |
| W4 | Push-поставка и writeback референсный путь | план |
| W5 | Векторный матчинг и авто-маппинг | план |
| W6 | Права на справочники и фильтры | Enterprise |
| W7 | Ссылки, иерархии, кодовые списки | план |

Полный целевой DoD волн — `TARGET-DOD.md` §3. Данный документ не заменяет
его, а фиксирует текущую рабочую границу прототипа.

### 7.0 Реализовано в P3-C1 (текущее дерево)

- Новый модуль `backend/connectors` с JDBC-транспортом (SPI `PullTransport`).
- Миграции V0045–V0047: jdbc-pull, transport passport, `connector_run`,
  consumer `connector-pull`, worker-функции.
- `ConnectorPullHandler`: маппинг на сервере, чанкованная загрузка через
  `loadIngestionBatch`, идемпотентность по событию+чанку, content-delta.
- API: `saveSourceTransport`, `enqueueConnectorRun`, `listConnectorRuns`.
- UI: выбор PostgreSQL, паспорт JDBC, кнопка «Запустить загрузку», история.
- Scheduler: `ConnectorScheduler` по расписанию через `list_due_connector_sources`,
  без дублей (pending-гвард + идемпотентный ключ на окно расписания).
- Discovery/auto-mapping: `PullTransport.describe` (metadata без чтения данных),
  `GET /source-systems/{id}/objects/discover`, `GET /mappings/suggest`
  (exact/synonym/containment + confidence), кнопка «Обнаружить колонки» в UI.
- Semantic recall: локальный детерминированный n-gram-индекс (`ngram-v1`),
  feature `semantic-similarity` в MatchingEngine, дубль с опечаткой и другим
  ИНН попадает в очередь стюарда (negative/positive acceptance).
- Freshness alert: `ops_source_freshness`, Prometheus-метрики
  `datapulse_connectors_source_freshness_*` и алерт `DataPulseSourceFreshnessStale`.
- Evidence: `tools/connector-pg-acceptance.mjs` (PASS: compose, discovery,
  авто-маппинг, JDBC pull PostgreSQL и MS SQL Server, golden, content-delta,
  scheduler, absence/retire issue + возврат без нового issue, semantic recall,
  SFTP×CSV/TSV/XLSX/JSON/NDJSON, S3×NDJSON/JSON/XLSX, SMB×CSV/XLSX/JSON/NDJSON,
  REST poll с cursor/paging через nextPagePath, серверный dry-run preview без
  записи, failure → quarantine → redrive, secrets negative probe), full-gate PASS.
- Evidence: `tools/connector-ui-acceptance.mjs` (браузерный JDBC-мастер на
  реальном Keycloak: создание jdbc-pull источника → discovery по переданному
  конфигу → серверный suggested mapping → активация → серверный dry-run без
  записи → enqueue → история прогона → golden, 9/9 PASS);
  `tools/staging-onboarding-acceptance.mjs` 27/27 PASS на финальной сборке.
- Evidence: `tools/delivery-push-acceptance.mjs` (PASS: публикация → подписка
  → снимок → JDBC-write в PostgreSQL и MS SQL по 3 строки с allowlist, upsert
  без дублей при повторной доставке, S3/NDJSON + SFTP/CSV + SMB/CSV + S3/XLSX
  выгрузки с манифестом sha256, FAILED на недоступном endpoint, redrive после
  исправления, секреты не утекают), full-gate PASS.

### 7.1 Целевой коннекторный набор и AI-ready

Полный каталог и приоритеты — `docs/CONNECTOR-AND-AI-STRATEGY.md`. Рыночный
набор обязан закрывать:

- вход: CSV/XLSX из файлов, SFTP, SMB, S3; JDBC PostgreSQL и MS SQL;
  универсальный REST poll; canonical REST push и файловый приёмник;
- выход: REST snapshots + события, JDBC-write в PostgreSQL/MS SQL, файловые
  выгрузки SFTP/SMB/S3, один референсный writeback;
- AI-ready: профилирование, авто-маппинг, векторный recall, семантические
  теги, версионируемые AI-правила; локальный дефолт без передачи данных
  наружу.

DoD для этого набора:

- [x] Источник подключается не более чем за 5 решений с dry-run и
      предложенным маппингом (браузер 9/9, серверный preview без записи).
- [x] Повторный полный срез не создаёт версии для неизменённых записей
      (content-delta probe).
- [x] Отсутствие записи в срезе обрабатывается по политике как issue
      (V0065; авто-retire запрещён, возврат записи не плодит issue).
- [x] Потребитель подключается мастером и получает только allowlist полей;
      credentials — только secretRef, значение резолвит система.
- [x] Обрыв JDBC-write/файловой поставки догоняется без дублей и потерь
      (failure → redrive probe, upsert idempotency).
- [x] Каждый канал имеет видимую свежесть, ошибки и quarantine
      (freshness metrics V0049, run journal, pipeline quarantine, channel status).
- [x] AI-предложение не выполняет мутацию без человека и не обходит SoD
      (авто-маппинг и dry-run только предлагают; merge/reject остаются у стюарда).
- [x] Community AI-дефолт не делает внешних сетевых вызовов (локальный
      n-gram индекс; сетевые вызовы — только явно сконфигурированные коннекторы).
- [ ] Смена embedding-модели — управляемый пересчёт с новой версией правила.

### 7.2 Сводка верификации текущего дерева (2026-08-14)

Живые прогоны на финальной сборке:

- `tools/connector-pg-acceptance.mjs` — 36/36 PASS (PG+MS SQL pull,
  SFTP/S3/SMB × CSV/TSV/XLSX/JSON/NDJSON, REST paging, preview без записи,
  absence issue + immutable + cross-tenant 404, failure → quarantine → redrive,
  секреты).
- `tools/delivery-push-acceptance.mjs` — 27/27 PASS (JDBC-write PG+MS SQL,
  SFTP/CSV, SMB/CSV+XLSX, S3/NDJSON+XLSX, манифесты sha256, allowlist,
  failure/redrive, секреты).
- `tools/connector-ui-acceptance.mjs` — 9/9 PASS (браузерный JDBC-мастер на
  реальном Keycloak: discovery по переданному конфигу → suggested mapping →
  dry-run → run → история → golden).
- `tools/staging-onboarding-acceptance.mjs` — 27/27 PASS (CSV-мастер, dry-run).
- `tools/full-gate.mjs` — ALL QUALITY GATES PASSED (580s), чистый инсталл
  V0001–V0065; `tools/quality-gate.mjs` — 28/28; backend-тесты и frontend
  typecheck PASS. После owner-бандла гейтов: connector-pg и delivery-push —
  обязательные child-proof-трипвайр стадии канонического full-gate,
  runner перепинован, ALL QUALITY GATES PASSED (774s) с этими стадиями.

Независимые ревью: Codd — APPROVE (0 блокеров); Norman — все находки устранены,
дизайн dry-run подтверждён; Hoare — APPROVE-WITH-CONDITIONS, два условия
переданы владельцу (см. §9, пункты 8–9) и закрыты owner-авторизацией
(расширение контракта принято, proposed-бандл гейтов установлен).

## 8. Handoff constraints

- Исполнитель не объявляет свою работу принятой; допустимые статусы:
  `READY FOR REVIEW`, `PARTIAL`, доказанный `PASS` конкретного gate.
- Независимые ревью по профилю изменений: Codd для данных/конкурентности,
  Norman для UX, Hoare для целостности гейтов.
- Frozen-изменения, NAS push, proposed-bundle installation, sign/release,
  upgrade rehearsal и production go/no-go требуют явной авторизации владельца.
- Рабочее дерево грязное; перед любым изменением зафиксировать baseline и не
  смешивать новые документы с release-candidate delta без явного согласия.

## 9. Открытые решения владельца, блокирующие полный прототип

Текущий CSV-срез можно показывать без них. Полный целевой 1.0 блокируется:

1. Лицензия Community (AGPL-3.0 vs Apache-2.0).
2. Референсный writeback-путь.
3. Русское имя Mastering Policy в UI.
4. Подтверждение NFR-целей.
5. T27: кодовые списки при одном администраторе.
6. Оси версионирования политики.
7. Writeback в Community 1.0.
8. Подтвердить расширение публичного контракта (`contracts/openapi/mdm.v1.json`:
   `previewConnectorSourceObject` и `discoverSourceObjectColumnsWithConfig`) как
   новую версию по ADR-0017, либо оформить proposed-бандл. — **ПРИНЯТО владельцем.**
9. Авторизовать proposed-бандл гейтов: вшить connector-pg/delivery-push (и
   connector-ui) acceptance в child-proof стадии `full-gate.mjs` и перепиновать
   frozen runner (trust-root pin) — сейчас токен «ALL QUALITY GATES PASSED» не
   защищает коннекторную поверхность. — **ПРИНЯТО и установлено владельцем**
   (connector-pg + delivery-push как обязательные стадии; connector-ui —
   браузерное доказательство вне canonical runner из-за Keycloak/Playwright).
10. Owner-acceptance статуса READY FOR REVIEW — **принято владельцем**
    («принимаем твои предложения», A + B + финальный acceptance).
