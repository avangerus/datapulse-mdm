# DataPulse Forge — архитектура режима

> Этот файл описывает сам режим разработки (Harness preset `datapulse-forge`),
> а не продукт. Карта продукта — в `docs/architecture/`, живой статус — в
> `docs/STATUS-BOARD.md`. Режим создан Creator Mode (сессия на пресете
> `cordis`) и развивается только там.

## Что это

`datapulse-forge` — специализированный режим непрерывной разработки продукта
DataPulse на DeepSeek Harness. Он формализует контракт репозитория
(`AGENTS.md`, `CLAUDE.md`) — ту же команду ролей, что раньше жила в
`.codex/agents/*.toml` (Codex) и `.claude/` (Claude Code), — нативными
инструментами Harness: 7 именованных инструментов делегирования с закреплённой
моделью и persona у каждого.

## Команда и model routing

Принцип: **Pro думает и судит; Flash исследует и исполняет.**

| Инструмент | Модель | Роль | Ответственность | Запрещено |
|---|---|---|---|---|
| `datapulse_explorer` (Scout) | deepseek-v4-flash | read-only исследователь | факты, call chains, тесты, гейты, пробелы | писать, проектировать, принимать |
| `datapulse_architect` (Sol) | deepseek-v4-pro | архитектор продукта | product boundary, MDM-инварианты, необратимые решения, дизайн итерации | редактировать код, диктовать внутренности |
| `datapulse_worker` (Terra) | deepseek-v4-flash | исполнитель | реализация принятого outcome, тесты | self-accept, push/install, расширение scope |
| `datapulse_fast_worker` (Luna) | deepseek-v4-flash | механический исполнитель | узкие правки с принятым дизайном | любые product/migration/security решения |
| `datapulse_db_reviewer` (Codd) | deepseek-v4-pro | DB/security-ревьюер | миграции, tenancy, SoD, idempotency, audit, outbox, populated upgrade | чинить находки в том же ходу |
| `datapulse_ux_reviewer` (Norman) | deepseek-v4-pro | product/UX-ревьюер | реальные браузерные journey, терминология, permissions UX | чинить находки |
| `datapulse_gate_reviewer` (Hoare) | deepseek-v4-pro | gate-ревьюер | честность тестов/гейтов/CI/poka-yoke | чинить проверяемый код |

Ведущий (корневой агент) работает на `deepseek-v4-pro` и оркестрирует плоскую
команду: все роли имеют `maxDepth: 0` (не делегируют), писатели работают
по одному, ревьюеры — только read-only и параллельно при независимых скоупах.

## Честные границы (least privilege)

Harness в этом развёртывании не даёт directory-scoped sandbox: все роли
разделяют один worktree и каталог инструментов. Изоляция ролей — **дисциплина**
(persona + maxDepth 0 + контроль ведущего + проверка результатов), а не
механизм. Поэтому:

- роли с запретом записи (Scout, Sol, Codd, Norman, Hoare) не пишут файлы —
  это требование persona и ведущего, а не песочницы;
- единственный enforced контур репозитория — installed poka-yoke
  (`tools/quality-gate.mjs`, frozen checksums), он действует одинаково для
  всех ролей.

## Цикл

```mermaid
flowchart LR
  OBSERVE --> DIAGNOSE --> PROPOSE --> IMPLEMENT --> VERIFY
  VERIFY --> REVIEW["INDEPENDENT REVIEW<br/>Codd / Norman / Hoare"]
  REVIEW --> EXPLAIN --> MAPS["UPDATE MAPS<br/>docs/"] --> REASSESS --> OBSERVE
```

- Каждый цикл — один маленький coherent batch; следующий цикл не начинается,
  пока текущий не проверен, не отревьюен и не отражён в документах.
- После каждых 5 циклов — Portfolio Review (ценность для пользователя,
  близость к production, что удалить/отложить).
- Полный протокол, гейты проверки и форматы — в скилле `datapulse-forge`;
  процедуры ревью — `datapulse-reviews`; релизный контур — `datapulse-release`.

## Human gates (только владелец)

Push/tag/release/NAS, установка proposed-артефактов, destructive-миграции,
ослабление frozen-инвариантов (checksums, SoD, tenant isolation, idempotency,
audit, outbox), смена лицензии, удаление крупной capability, изменение
security/trust model, production-данные/креденшелы, принятие P0/P1 риска.
Формат: проблема → варианты A/B/C → рекомендация → последствия → одно решение
владельца.

## Живая карта состояния

| Слой | Файл |
|---|---|
| CURRENT_STATE | `docs/STATUS-BOARD.md` (+ архив `PROJECT_STATUS.md`) |
| SYSTEM_MAP / COMPONENTS | `docs/architecture/`, `architecture/modules.json` |
| DECISIONS / ADR | `docs/architecture/adr/` |
| DEVELOPMENT_GRAPH | `docs/forge/DEVELOPMENT_GRAPH.md` |
| AGENT_STATUS | `docs/forge/AGENT_STATUS.md` |
| Архитектура режима | `docs/forge/PRESET.md` (этот файл) |
| Proposals | `docs/forge/proposals/` |

Владелец не читает траектории агентов — он читает эти документы.

## Состав пресета

`${DSH_HOME}/.agent-presets/datapulse-forge/`:
`agent.cordis.yml` (композиция: persona, инструменты, 7 ролей),
`preset.yml` (метаданные), `skills/` (datapulse-forge, datapulse-reviews,
datapulse-release).

Cordis-инструменты в пресете намеренно отсутствуют: их провайдеры
процесс-глобальны и конфликтуют с пресетом `cordis`. Композицию меняет
Creator Mode.

## Как запустить рабочую сессию

1. Открой DeepSeek Harness Web GUI, создай новую сессию в рабочей директории
   `<repository-root>`.
2. Выбери preset **DataPulse Forge** (id `datapulse-forge`), root-модель
   `deepseek-v4-pro`.
3. Стартовый Goal (скопировать в `/goal`):

```text
Coordinate: PROD — продолжение автономного пути к production-ready R1.0
Goal: закрыть следующий блок P0-ремедиации (по docs/forge/DEVELOPMENT_GRAPH.md)
и провести первый полный цикл Forge: OBSERVE → PROPOSE → IMPLEMENT → VERIFY →
независимое ревью (Codd/Norman/Hoare по матрице) → EXPLAIN.
Exit gate: full-gate PASS, ревью ACCEPT, docs/STATUS-BOARD.md и
docs/forge/AGENT_STATUS.md обновлены.
```

4. Агент сам прочитает `AGENTS.md`/`CLAUDE.md` и живую карту состояния.
