# DataPulse: status and release roadmap

Этот файл отвечает на три вопроса: где проект находится сейчас, как называется
текущая итерация и что должно произойти до релиза. Обновляется при завершении
каждой итерации.

## Текущая координата

- Текущий этап: `P2-I3` — Product UX и onboarding, PARTIAL (UX закрыт в рамках доступных API; полное
  соответствие требует нового backend — см. раздел P2-I3).
- Зафиксированный baseline: `fd2529c` — reviewed poka-yoke bundle активирован; поверх него P2-I2
  добавил воспроизводимый локальный staging, а P2-I3 — русскоязычное рабочее место MDM (Обзор,
  понятная навигация, выбор вместо ручного ввода UUID, объяснение терминов, browser acceptance),
  без изменения frozen-артефактов.
- Состояние: DB/API-инварианты, upgrade safety, executable probes, E2E, локальные механические
  gates, production-like staging и понятный русскоязычный UI готовы.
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
| `P3-I1` | UAT и пилот | Реальная модель и данные; бизнес-сценарии приняты пилотной группой | PLANNED |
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

## Следующая итерация: P2-I4 (operations readiness)

Метрики, логи, алерты, backup/restore и проверенные runbooks.

## Правило завершения итерации

Итерация получает `DONE` только когда выполнен её exit gate и сохранены
воспроизводимые доказательства. Зелёный самоотчёт без механической проверки не
закрывает итерацию. После закрытия обновляются текущая координата, baseline,
статус строки roadmap и следующая итерация.
