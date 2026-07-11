# DataPulse: status and release roadmap

Этот файл отвечает на три вопроса: где проект находится сейчас, как называется
текущая итерация и что должно произойти до релиза. Обновляется при завершении
каждой итерации.

## Текущая координата

- Текущий этап: `P2-I2` — production-like local staging закрыт (DONE).
- Зафиксированный baseline: `fd2529c` — reviewed poka-yoke bundle активирован; поверх него
  P2-I2 добавил воспроизводимый локальный staging (реальный Keycloak OIDC, раздельные DB-роли
  runtime/worker/admin, persistent volumes, executable acceptance) без изменения frozen-артефактов.
- Состояние: DB/API-инварианты, upgrade safety, executable probes, E2E, локальные механические
  gates и production-like staging готовы.
- `P2-I1` — PARTIAL/DEFERRED: Synology Git Server даёт только bare git (нет PR/required CI).
- Следующая итерация: `P2-I3` — operations readiness (метрики, логи, алерты, backup/restore, runbooks).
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
| `P2-I3` | Operations readiness | Метрики, логи, алерты, backup/restore и проверенные runbooks | PLANNED |
| `P2-I4` | NFR и security | Load/soak, concurrency, tenant penetration, dependency/license checks | PLANNED |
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

## Следующая итерация: P2-I3 (operations readiness)

Метрики, логи, алерты, backup/restore и проверенные runbooks.

## Правило завершения итерации

Итерация получает `DONE` только когда выполнен её exit gate и сохранены
воспроизводимые доказательства. Зелёный самоотчёт без механической проверки не
закрывает итерацию. После закрытия обновляются текущая координата, baseline,
статус строки roadmap и следующая итерация.
