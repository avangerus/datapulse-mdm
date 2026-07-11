# DataPulse: status and release roadmap

Этот файл отвечает на три вопроса: где проект находится сейчас, как называется
текущая итерация и что должно произойти до релиза. Обновляется при завершении
каждой итерации.

## Текущая координата

- Текущий этап: `P1-CLOSEOUT` — фундамент Phase 1 закрыт.
- Зафиксированный baseline: `fd2529c` — reviewed poka-yoke bundle активирован.
- Состояние: DB/API-инварианты, upgrade safety, executable probes, E2E и локальные
  механические gates готовы.
- Следующая итерация: `P2-I1` — внешняя защита репозитория и CI.
- До production: staging, эксплуатационная готовность, NFR/security, UAT/pilot,
  Release Candidate и контролируемый rollout.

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
| `P2-I1` | Внешняя защита репозитория | Protected `master`, no force-push, CODEOWNERS и все CI jobs required | NEXT |
| `P2-I2` | Production-like staging | Реальные IdP/DB roles/secrets; deploy, migrate, smoke и E2E воспроизводимы | PLANNED |
| `P2-I3` | Operations readiness | Метрики, логи, алерты, backup/restore и проверенные runbooks | PLANNED |
| `P2-I4` | NFR и security | Load/soak, concurrency, tenant penetration, dependency/license checks | PLANNED |
| `P3-I1` | UAT и пилот | Реальная модель и данные; бизнес-сценарии приняты пилотной группой | PLANNED |
| `P3-I2` | Release Candidate | Freeze, tag `v0.1.0-rc.1`, SBOM, pinned/signed images, upgrade rehearsal | PLANNED |
| `P3-I3` | Production rollout | Backup, миграция, canary, go/no-go и проверенный rollback | PLANNED |
| `P4-I1` | Post-release stabilization | 24–72 часа наблюдения, triage и подтверждённые SLO | PLANNED |

## Ближайшая итерация: P2-I1

Цель: сделать удалённую ветку, а не локальную рабочую копию, окончательным
источником истины.

Exit gate:

1. `master` защищён от прямого push и force-push.
2. Изменения проходят через pull request.
3. CODEOWNERS review обязателен для migrations, gates, probes, CI и contracts.
4. Все jobs из `.github/workflows/quality-gates.yml` являются required checks.
5. CI secrets разделены для runtime, worker и admin и не хранятся в репозитории.
6. Тестовый pull request с намеренно сломанной миграцией и probe действительно
   не может быть смержен.

## Правило завершения итерации

Итерация получает `DONE` только когда выполнен её exit gate и сохранены
воспроизводимые доказательства. Зелёный самоотчёт без механической проверки не
закрывает итерацию. После закрытия обновляются текущая координата, baseline,
статус строки roadmap и следующая итерация.

