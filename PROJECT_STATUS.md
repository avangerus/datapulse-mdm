# DataPulse: status and release roadmap

Этот файл отвечает на три вопроса: где проект находится сейчас, как называется
текущая итерация и что должно произойти до релиза. Обновляется при завершении
каждой итерации.

## Текущая координата

- Текущий этап: `P3-I1` — Supplier Stewardship Vertical Slice, PARTIAL (сквозной рабочий контур
  data steward по домену «Поставщик» на реальных API; часть IA требует нового backend — см. раздел P3-I1).
- Зафиксированный baseline: `fd2529c` — reviewed poka-yoke bundle активирован; поверх него P2-I2
  добавил воспроизводимый локальный staging, P2-I3 — русскоязычное рабочее место MDM, а P3-I1 —
  первый настоящий пользовательский контур для data steward (Обзор, Мастер-данные, Проверка дублей,
  Заявки, Качество, Публикации) на основе утверждённого макета, без изменения frozen-артефактов.
- Состояние: DB/API-инварианты, upgrade safety, executable probes, E2E, локальные механические
  gates, production-like staging и рабочий vertical slice steward готовы.
- `P2-I1` — PARTIAL/DEFERRED: Synology Git Server даёт только bare git (нет PR/required CI).
- Следующая итерация: `P2-I4` — operations readiness (метрики, логи, алерты, backup/restore, runbooks).
- До production: эксплуатационная готовность, NFR/security, UAT/pilot, Release Candidate и
  контролируемый rollout.

## Как именуем работу

Формат основной итерации: `P<phase>-I<iteration>`.

Примеры:

- `P2-I1` — первая итерация Release Engineering;
- `P3-I2` — вторая итерация Product Validation;
- `RC1`, `RC2` — конкретные release candidates;
- `GA` — production general availability.

Аудит является проверкой внутри итерации, а не отдельной фазой:
`P2-I1-A1`, `P2-I1-A2`. Исторические Audit 4–9 относятся к завершённому
hardening Phase 1 и больше не продолжаются без нового изменения threat model.

Каждый отчёт и задача должны начинаться строкой вида:

```text
Coordinate: P2-I1
Goal: protected repository and mandatory remote CI
Exit gate: ...
```

## Дорожная карта

| Координата | Цель | Критерий выхода | Статус |
|---|---|---|---|
| `P1-CLOSEOUT` | MDM foundation и poka-yoke | V0001–V0017, probes, upgrade, E2E и установленный full-gate зелёные | DONE |
| `P2-I1` | Внешняя защита репозитория | Protected `master`, no force-push, CODEOWNERS и все CI jobs required | PARTIAL/DEFERRED |
| `P2-I2` | Production-like staging | Реальные IdP/DB roles/secrets; deploy, migrate, smoke и E2E воспроизводимы | DONE |
| `P2-I3` | Product UX и onboarding | Русское рабочее место MDM: Обзор, навигация, выбор вместо UUID, объяснения, browser acceptance | PARTIAL |
| `P2-I4` | Operations readiness | Метрики, логи, алерты, backup/restore и проверенные runbooks | PLANNED |
| `P2-I5` | NFR и security | Load/soak, concurrency, tenant penetration, dependency/license checks | PLANNED |
| `P3-I1` | Supplier Stewardship vertical slice | Рабочий контур data steward (Обзор, Мастер-данные, Проверка дублей, Заявки, Качество, Публикации) на реальных API; браузерная приёмка проходит сквозной путь; UAT/пилот на реальных данных — следующим шагом | PARTIAL |
| `P3-I2` | Release Candidate | Freeze, tag `v0.1.0-rc.1`, SBOM, pinned/signed images, upgrade rehearsal | PLANNED |
| `P3-I3` | Production rollout | Backup, миграция, canary, go/no-go и проверенный rollback | PLANNED |
| `P4-I1` | Post-release stabilization | 24–72 часа наблюдения, triage и подтверждённые SLO | PLANNED |

## P2-I1 — PARTIAL/DEFERRED

Цель была: сделать удалённую ветку, а не локальную рабочую копию, окончательным
источником истины (protected `master`, PR, required CI, CODEOWNERS-gating).

Фактический remote — Synology Git Server по
`ssh://mike@192.168.1.4/volume1/homes/mike/repos/datapulse.git`, используемый ТОЛЬКО как
bare Git Server. Он **не** предоставляет pull requests, branch protection UI или required
status checks, поэтому части exit gate, зависящие от PR/CI на стороне сервера, невыполнимы
на текущей инфраструктуре.

- Выполнимо/действует: force-push и delete `master` запрещены (server-side hook/конфигурация);
  CODEOWNERS и `.github/workflows/quality-gates.yml` присутствуют в репозитории; локальный
  установленный poka-yoke (pre-tool/stop-gate) enforced.
- Отложено (DEFERRED): PR-обязательность, required-checks gating и «сломанный PR не мержится»
  требуют GitHub/GitLab-класса сервера либо self-hosted CI — вне возможностей Synology bare git.

Статус: `PARTIAL/DEFERRED`. Возобновить при появлении PR/CI-совместимого remote.

## P2-I2 — Production-like local staging (DONE)

Exit gate исполнен полностью и воспроизводимо на Docker Desktop (все вычисления/контейнеры
локальные; NAS не задействован):

1. PostgreSQL 18, backend, frontend — pinned images, healthchecks, dependency ordering,
   persistent volumes (`deploy/compose.yaml` + `deploy/compose.staging.yaml`).
2. Реальный OIDC через локальный Keycloak (`quay.io/keycloak/keycloak:26.7.0`, pinned digest, собственный
   `keycloak-db`), browser Authorization Code + PKCE и issuer `http://localhost:8081/realms/datapulse`;
   backend валидирует issuer и RS256-подпись через private-network JWKS — не тестовый JWT stub.
3. Раздельные DB-креды: `app_runtime` / `app_worker` / `app_admin`, каждый со своим секретом
   (Z999 mandatory+distinct); no fallback/default password.
4. Config-mgmt: `deploy/.env.example` (только имена), реальные значения — в git-ignored env
   ВНЕ дерева репозитория; `tools/staging.mjs gen-secrets` (значения не печатаются) + fail-fast
   на отсутствующих/совпадающих секретах.
5. Lifecycle: `tools/staging.mjs up|status|health|logs|down|reset` (down сохраняет данные;
   reset destructive, требует `--yes`, ограничен project `datapulse-staging`).
6. Bootstrap: чистая БД применяет V0001–V0017; IdP realm/client/scopes/users создаются из
   `deploy/staging/keycloak/datapulse-realm.template.json`; reviewer-subject привязан к
   `data_steward` через `app_admin`.
7. Executable staging acceptance (`tools/staging-acceptance.mjs`) — **7/7 PASS** живьём:
   unauthenticated→401; real Keycloak JWT (RS256 против JWKS)→разрешённый вызов; tenant
   isolation; ingestion→matching→golden; independent approval + SoD rejection; restart
   контейнеров сохраняет данные; `app_runtime` не может исполнять worker/admin функции (42501).
8. Последовательно: staging acceptance (7/7) → `node tools/full-gate.mjs` (ALL QUALITY GATES
   PASSED, 226s; probes V15 17/17 + V16 4/4, UPGRADE-PROBE 10/10, E2E PHASE 1 PASSED).

Статус: `DONE`.

## P2-I3 — Product UX и onboarding (DONE)

Техническая оболочка над API превращена в понятное русскоязычное рабочее место MDM. Реализовано
строго поверх РЕАЛЬНО поддержанных API — без фиктивных кнопок и mock-операций:

1. Полностью русская терминология: центральный словарь `frontend/src/shared/i18n.ts` переводит
   внутренние enum-коды (статусы, решения, серьёзность, тип связи, операции патча) в русские
   подписи; исходные коды остаются в раскрываемом блоке «Технические сведения».
2. Главная «Обзор» (маршрут по умолчанию): описание MDM, визуальный путь данных
   (Источник → Загрузка → Сопоставление → Мастер-запись → Качество → Согласование → Публикация),
   состояние системы, честные показатели (что нельзя посчитать без API — помечено явно), явные
   следующие действия, блок «Термины».
3. Навигация по реально поддержанным функциям: Обзор · Источники и загрузки · Мастер-записи ·
   Качество данных · Дубликаты · Задачи · Заявки на изменение.
4. Объяснение терминов в интерфейсе (источник, загрузка, мастер-запись, заявка на изменение,
   задача — с явным различием «задача vs заявка»).
5. Ручной ввод UUID/кодов заменён выбором: тип сущности — select из `GET /models`; состояние ЖЦ и
   событие ЖЦ — select; фильтр по entity-UUID убран в пользу перехода из списка/карточки.
6. Человекочитаемые названия в таблицах; UUID/correlation/idempotency/enum — в копируемых
   «Технических сведениях».
7. Новый экран «Источники и загрузки» открывает ранее скрытые, но поддержанные операции загрузки
   (`POST /source-records[/bulk]` с клиентской canonical-JSON контрольной суммой) + поиск партии.
8. Пустые состояния объясняют почему пусто / что сделать / куда перейти; формы получили видимую
   inline-валидацию причины, подписи и примеры.

Browser acceptance (`tools/staging-ui-acceptance.mjs`, Playwright/Chromium против production-сборки
UI на http://localhost:8080) — **7/7 PASS** вживую: реальный вход через staging Keycloak (пароль из
локального env, не печатается); нет console errors/pageerror/requestfailed/неожиданных 4xx-5xx;
русская «Обзор» с объяснением процесса; навигация без ручного UUID; человекочитаемые названия;
различимые «Задачи» и «Заявки»; открытие карточки мастер-записи из списка; выход и повторный вход.
Playwright установлен ВНЕ дерева репозитория (`~/.datapulse/ui-acceptance`); это отдельная
обязательная команда staging-гейта (`node tools/staging.mjs up && node tools/staging-ui-acceptance.mjs`),
исполняется вручную/в staging-гейте (remote CI отложен вместе с P2-I1).

Обязательные проверки (исполнены последовательно): `npm run typecheck` ✓, in-container `npm run build`
(frontend-стадия full-gate) ✓, `node tools/staging-ui-acceptance.mjs` → 7/7 ✓,
`node tools/staging-acceptance.mjs` → 7/7 ✓, `node tools/full-gate.mjs` → ALL QUALITY GATES PASSED ✓.

Backend-гэпы (обойдены честно; кандидаты для будущего backend-этапа, миграции не требуют):
- нет tenant-wide count/summary API → показатели Обзора считаются по одной странице списков, а
  quality-issues (tenant-wide), источники и партии загрузки помечены «недоступно без отдельного API»;
- источник (source system) не является ресурсом (нет list/create) → «Источники и загрузки» — экран
  загрузки; список источников — только встречавшиеся в текущей сессии;
- нет `/tasks` API → «Задачи» — клиентская агрегация (заявки на согласовании + дубликаты + качество);
- нет get-one-model API → события ЖЦ берутся из канонического набора FSM;
- quality-issues доступны только per-entity.

Remediation по независимому UX-review (отдельный commit): человекочитаемая identity (имя из JWT
`preferred_username`/`name`, а не subject UUID; права по-русски; subject/scope-коды в «Технических
сведениях»; realm-mappers добавлены); настоящий logout через OIDC end-session (Keycloak SSO завершается,
без бесшумного re-login); `entityType`/`modelId`/`requestedBy` не выдаются за имена (коды/subject — в
«Технических сведениях»); простая key/value загрузка вместо обязательного JSON (raw JSON — раскрываемый
режим интегратора); lifecycle-события без ложной гарантии допустимости; усиленный browser acceptance
(реальная загрузка новой записи → появление → открытие → заявка; настоящий logout; отсутствие UUID/raw-scope
на Обзоре; fail-loud). Усиленный acceptance — обязательная команда staging-гейта.

Статус: **PARTIAL**. Полностью закрыть требует нового backend API (реализованы честные срезы, не фейки):
- display-name API для моделей и пользователей (сейчас `entityType`/`modelId` — коды, `requestedBy` —
  subject; человекочитаемых имён нет);
- get-one-model (lifecycle.transitions) — без него точный список допустимых lifecycle-событий недоступен;
- реестр source systems (list/create) — «Источники» остаются экраном загрузки + session-local список;
- tenant-wide count/summary API — показатели Обзора считаются по одной странице; часть помечена «недоступно».
Шесть исходных пользовательских замечаний закрыты в рамках доступных API.

## P3-I1 — Supplier Stewardship Vertical Slice (PARTIAL)

Утверждённый статический макет (`design/mdm-supplier-prototype.html`, референс — не в репозитории)
превращён в первый настоящий рабочий контур data steward по домену «Поставщик». Прежняя
информационная архитектура (техническая API-консоль) заменена; архитектура остаётся schema-driven —
`supplier` не зашит в ядро компонентов (тип берётся из `GET /models`).

Что реально работает (проверено браузером вживую):
1. Новая оболочка: тёмный sidebar + топбар с именем пользователя, IA роли data steward — Обзор ·
   Мастер-данные · Проверка дублей · Заявки на изменения · Качество · Публикации; администрирование
   (Источники и загрузки) вынесено в отдельную группу и не смешано с ежедневной работой.
2. Обзор: только реальные показатели (число моделей, открытых дублей, заявок на согласовании) и живая
   очередь (открытые дубли + заявки со ссылками); отсутствующие tenant-wide итоги честно помечены «—».
3. Мастер-данные: список с бизнес-колонками (название, ИНН, источники, качество, статус, обновлено),
   поиск по названию/ИНН и фильтры, переход в карточку кликом; UUID — только в «Технических сведениях».
4. Карточка Golden Record с вкладками (Обзор · Исходные записи · Качество · Дубли · История/lineage ·
   Заявки): бизнес-заголовок (имя + ИНН + статус + качество), атрибуты с правилом отбора и
   достоверностью, связанные исходные записи, проблемы качества, ссылка на разбор дублей, история версий.
5. Проверка дублей: сравнение по колонкам с подсветкой совпадений/конфликтов, сработавшие правила,
   итоговый балл совпадения, действия merge / не дубль / запрет связывания / отложить — опасные
   требуют подтверждения и причины.
6. Заявка на изменение: человекочитаемая форма (выбор атрибута, текущее и новое значение, причина);
   JSON Patch — только в раскрываемом техническом режиме, не в основном UI.
7. Качество: записи с пониженным качеством выбранного типа; проблемы открываются в карточке записи.
8. Публикации: честный экран об отсутствии delivery/публикаций API (без выдуманных потребителей и SLA).

Минимальное read-only расширение backend (в рамках дозволенного; frozen-миграции не тронуты,
tenant isolation сохранена): сводка `GET /entities/{type}` теперь проецирует бизнес-ключ (ИНН из
`payload.taxId`) и активные системы-источники (агрегат из non-removed memberships), чтобы список
поставщиков показывал ИНН и источники без N+1. Покрыто `staging-acceptance` (проверка 4 утверждает
оба поля) и живым e2e.

Browser acceptance (`tools/staging-ui-acceptance.mjs`, Playwright/Chromium против production-сборки UI)
— **10/10 PASS** вживую: реальный вход через staging Keycloak (пароль из локального env, не печатается);
человекочитаемое имя, без UUID/raw-scope; список поставщиков → поиск → карточка кликом; Golden Record
и происхождение значений; исходные записи; проблема качества; сравнение дублей; создание заявки через
обычную форму; отсутствие console/page/failed-request и неожиданных 4xx-5xx; настоящий logout (повторный
вход требует форму Keycloak). Данные (поставщики, review-band дубль, quality issue) засеяны через
РЕАЛЬНЫЙ ingestion API — не фейки и не переиспользованные фикстуры. Playwright — вне дерева репозитория.

Обязательные проверки (последовательно): `npm run typecheck` ✓; in-container `npm run build`
(frontend-стадия full-gate) ✓; `node tools/staging-ui-acceptance.mjs` → 10/10 ✓;
`node tools/staging-acceptance.mjs` → 7/7 ✓; `node tools/full-gate.mjs` → ALL QUALITY GATES PASSED (176s)
✓ (probes V15 17/17 + V16 4/4, UPGRADE-PROBE 10/10, E2E PHASE 1 PASSED).

Побочно исправлен реальный дефект отображения: балл совпадения (шкала 0..100+) показывался через
`formatPercent` как «9727%» — теперь выводится как целое число (`formatScore`).

Заменённые/скрытые старые маршруты: убран отдельный экран «Задачи» (дублировал Проверку дублей +
Заявки; удалён без потери возможностей — обе функции доступны как отдельные разделы IA); «Источники и
загрузки» перенесены из ежедневной навигации в группу «Администрирование».

Backend-гэпы (обойдены честно, не фейки; кандидаты для будущего backend-этапа, миграции не требуют):
- нет delivery/публикаций API → раздел «Публикации» — честный экран об отсутствии API, без данных;
- provenance хранит версию исходной записи, но не её систему-источник по имени → «источник каждого
  значения» на карточке показан как правило отбора + достоверность; имя системы — во вкладке
  «Исходные записи»; альтернативные значения атрибута backend в provenance не возвращает;
- нет API «дубли конкретной записи» → вкладка «Дубли» на карточке ведёт в общий раздел «Проверка дублей»;
- нет tenant-wide count/summary → итоги Обзора считаются по спискам; часть помечена «—»;
- нет display-name API для моделей/пользователей → тип объекта показан кодом, автор заявки — «—» при UUID.

Статус: **PARTIAL**. Сквозной путь data steward (открыть список → найти → карточка → Golden +
происхождение → исходные записи → качество → дубли → заявка → история) работает на реальных API и
проверен браузером. DONE не заявляется, пока раздел «Публикации» без backend и provenance не несёт
имя системы-источника/альтернативы — это честные ограничения, а не статические/фиктивные экраны.

## P3-I1-R1 — Product UX remediation (поверх 3239077)

Независимый Playwright-UX-аудит поставил P3-I1 REJECT: рабочее место всё ещё протекало техническими
деталями (сырые attribute path, feature id, UUID, JSON, коды типов), а раздел «Публикации» и форма
загрузки источников были тупиками. Remediation закрывает обязательные замечания в рамках доступных API
(generated `contracts.ts` заморожен — новые операции невозможны), без изменения frozen-миграций,
checksums, probes, hooks и без ослабления tenant isolation / SoD / idempotency.

Что сделано (проверено браузером вживую):
1. Эталонная запись (Golden Record→«Эталонная запись»): по каждому атрибуту — бизнес-имя, значение,
   **система-источник + внешний ID записи**, правило выбора простыми словами («Внесено согласованной
   заявкой», «Самое свежее подтверждённое значение», «Зафиксировано вручную») и словесная достоверность
   («Очень высокая»…«Низкая»). Сырой путь, rule id, точный процент, версия-UUID — только в «Технических
   сведениях». Единственное read-only расширение backend: `GET /entities/{type}/{id}` (провенанс) теперь
   join'ит `attribute_provenance → source_record_version → source_record` и отдаёт `sourceSystem` /
   `sourceExternalId` (tenant-safe через RLS транзакции; ответная схема в OpenAPI дополнена, `contracts.ts`
   не затронут — операции/события не менялись).
2. Проверка дублей: техническая матрица заменена решением на естественном языке («Почему записи
   считаются дублями»: «ИНН совпадает», «Юридическое наименование похоже на 91%», «Адрес различается —
   конфликт») + предполагаемый результат («Если объединить»: что пересчитается, какие значения могут
   измениться). Feature id, веса и дробные scores — в «Технических сведениях». Четыре действия и
   подтверждение опасных сохранены.
3. Schema-driven редакторы значений (тип выводится из текущего значения — единственный доступный сигнал
   без model-schema API): в форме заявки и в ручных фиксациях атрибут выбирается из модели (бизнес-имена,
   не сырой path), значение вводится контролом по типу (текст/число/дата/да-нет). Свободный ввод пути
   атрибута убран.
4. Качество: причина запрашивается **только после выбора действия** по конкретной проблеме (нет мёртвого
   обязательного поля «Причина» на пустом экране); правила и ID проблем — в «Технических сведениях».
5. Единый словарь код→бизнес-имя (`i18n.ts`): типы объектов, имена атрибутов, правила выбора,
   достоверность — без точечных подмен по компонентам. Основной UI полностью на русском (убраны
   англоязычные eyebrow «Golden Records»/«Change Requests»/«Stewardship»/«Data Quality»; «data steward»
   → «ответственный за данные»).
6. Убраны тупики из основной навигации (честно отложено в P3-I2): «Публикации» (нет delivery API) и
   «Источники и загрузки» (нет model/registry API для schema-driven формы — произвольный ввод имён полей
   недопустим в потоке стюарда). Внутреннее сообщение «нет delivery API» больше не показывается.

Честно отложено в P3-I2 (backend-гэпы, миграции не требуют): раздел «Публикации» и распространение по
потребителям (нужен delivery/read API); онбординг источников через schema-driven форму (нужен
per-model schema API и реестр систем-источников); подсказка допустимых имён полей и enum/pattern в
редакторах значений (сейчас тип выводится из значения); API «дубли конкретной записи» (вкладка «Дубли»
ведёт в очередь с готовым фильтром по типу); display-name API для моделей/пользователей.

Обязательные проверки (последовательно): `npm run typecheck` ✓; staging reset+up (in-container
`npm run build`) ✓; усиленный `node tools/staging-ui-acceptance.mjs` (реальный вход, provenance с
источником, естественный язык дублей, field-control ключевых форм, отсутствие тупиков, настоящий logout)
— **12/12 PASS**; `node tools/staging-acceptance.mjs` — **7/7 PASS**; `node tools/full-gate.mjs` —
**ALL QUALITY GATES PASSED (269s)** (14 policy-гейтов, backend build с тестами, probes V15 17/17 + V16
4/4, upgrade 10/10, e2e phase-1 PASSED; GENERATED-гейт зелёный — `contracts.ts` не затронут);
`git diff --check` чисто, no-secrets — чисто. Скриншоты (1366×768 и 1920×1080) сняты и просмотрены
независимо: эталонная запись с источником/правилом/достоверностью, дубли на естественном языке,
field-control формы заявки — утечек нет.

Статус: **PARTIAL** — все обязательные UX HIGH findings аудита закрыты и проверены браузером; полное
соответствие (Публикации, онбординг источников, enum/pattern в редакторах, per-record дубли,
display-name) требует нового backend и вынесено в P3-I2. Отдельный remediation-коммит поверх 3239077,
без push.

## Следующая итерация: P2-I4 (operations readiness)

Метрики, логи, алерты, backup/restore и проверенные runbooks.

## Правило завершения итерации

Итерация получает `DONE` только когда выполнен её exit gate и сохранены
воспроизводимые доказательства. Зелёный самоотчёт без механической проверки не
закрывает итерацию. После закрытия обновляются текущая координата, baseline,
статус строки roadmap и следующая итерация.
