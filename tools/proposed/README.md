# Предлагаемые замены замороженных poka-yoke артефактов

Файлы `tools/quality-gate.mjs`, `tools/full-gate.mjs`, `tools/render-contracts.mjs`,
`tools/migration-checksum.mjs`, `tools/e2e-phase1.mjs`, `database/verify-invariants.sql`,
`.claude/settings.json` и `.claude/hooks/**` заморожены pre-tool-хуком: агент не может
изменить их сам (в том числе через Bash). Замена выполняется только человеком.

## Как применить — ОДНА операция из ЧЕТЫРЁХ файлов

Установка атомарна: `settings.json`, `pre-tool.mjs`, `full-gate.mjs` и `quality-gate.mjs`
копируются вместе. Копирование только части оставляет гейт `HOOK_INTEGRITY` красным —
это намеренный tripwire (см. ниже).

Вручную, вне Claude Code (или из терминала, не управляемого хуками):

```
copy tools\proposed\settings.json    .claude\settings.json
copy tools\proposed\pre-tool.mjs     .claude\hooks\pre-tool.mjs
copy tools\proposed\full-gate.mjs    tools\full-gate.mjs
copy tools\proposed\quality-gate.mjs tools\quality-gate.mjs
```

Затем `node tools/quality-gate.mjs` — все 13 гейтов, включая `HOOK_INTEGRITY`, должны
остаться зелёными (проверено копированием набора в отдельный checkout: 12/13, красный
только `GIT` из-за отсутствия `.git` в scratch-каталоге).

### Почему нужен именно ЧЕТвёртый файл (`quality-gate.mjs`)

Активный `tools/quality-gate.mjs` зашивает **относительную** строку Stop-хука
(`"node .claude/hooks/stop-gate.mjs"`). Как только устанавливается `settings.json` с
**абсолютными** `$CLAUDE_PROJECT_DIR`-командами, старый gate падает на `HOOK_INTEGRITY`.
Предлагаемый `quality-gate.mjs` сверяет именно абсолютные Pre/Post/Stop-команды
(`node "$CLAUDE_PROJECT_DIR/.claude/hooks/pre-tool.mjs"`,
`node "$CLAUDE_PROJECT_DIR/tools/quality-gate.mjs"`,
`node "$CLAUDE_PROJECT_DIR/.claude/hooks/stop-gate.mjs"`, timeout ≥ 3600) и требует
маркеры защиты `e2e-phase1.mjs` / `migration-checksum.mjs` / `verify-invariants.sql`
в `pre-tool.mjs`. Поэтому 4 файла — единый неделимый набор.

## Что меняют предложенные версии

### full-gate.mjs
1. **Гонка initdb (стадия 4):** проба готовности через TCP (`pg_isready -h 127.0.0.1`).
   Временный initdb-сервер официального образа postgres слушает только unix-socket,
   поэтому socket-проба под нагрузкой успевает «поймать» временный сервер и падает
   на «database system is shutting down».
2. **Сериализация прогонов и освобождение lock'а:** эксклюзивный lock-каталог в TEMP с
   PID владельца. Ошибочный прогон теперь устанавливает `process.exitCode` (не
   `process.exit`), поэтому `finally` и обработчик `exit` выполняются и lock снимается;
   lock, оставленный мёртвым процессом, переиспользуется однократно (аудит 3: прежний
   `process.exit(1)` в catch оставлял вечный lock).
3. **Стадия 6 — E2E:** полный 16-шаговый сценарий приёмки (`tools/e2e-phase1.mjs`)
   включён в тот же gate, а не выполняется отдельно вручную.

### pre-tool.mjs
Корень репозитория берётся из `import.meta.dirname` (а не из cwd процесса), поэтому
`Edit`/`Write` с `cwd=frontend` больше не обходит проверки миграций/frozen-артефактов.
Расширен frozen-набор: добавлены `tools/e2e-phase1.mjs`, `tools/migration-checksum.mjs`,
`database/verify-invariants.sql`. Bash-команды, упоминающие защищённый артефакт,
проверяются **allowlist'ом**. Закрыты продемонстрированные аудитами 3–4 обходы:
- многострочная команда, где второй процесс на новой строке ехал на разрешённой первой
  (`git log\npython -c ...`) — при защищённом имени любая новая строка = fail-closed;
- `git diff --out=` / `--output=` / `-o` / `-O`, `git diff --ext-diff`,
  `git show --textconv`, `rg --pre` / `--pre-glob` — write/exec-флаги, превращающие
  read-only инструмент в писателя/исполнителя, отклоняются даже внутри read-формы;
- process substitution `<(...)` / `>(...)` — даже после allowlisted `cat`/`git`/`rg` —
  запускает скрытый процесс и блокируется;
- запись **существующей** миграции интерпретатором (`python -c`, `perl -e`, `ruby -e`,
  `node -e`, `pwsh`), PowerShell `[IO.File]::WriteAllText/WriteAllLines/AppendAllText`,
  а также `tee`/`dd`/`cp`/`mv` на путь миграции — заблокированы; передача пути миграции
  как аргумента единственному read-скрипту (`migration-checksum.mjs`) остаётся разрешённой;
- Edit `checksums.json` симулируется: `old→new` применяется к содержимому на диске,
  `JSON.parse` before/after, и любое изменение/удаление существующей пары
  `миграция→hash` (даже частичной подстрокой) отклоняется; `Write` запрещён вовсе.

### quality-gate.mjs
Копия активного gate, отличается только `gateHookIntegrity`: сверяет **абсолютные**
`$CLAUDE_PROJECT_DIR`-команды всех трёх хуков (совпадают с `settings.json`) и требует
маркеры защиты `e2e-phase1.mjs` / `migration-checksum.mjs` / `verify-invariants.sql`
в `pre-tool.mjs`. Без него активный gate падал бы на `HOOK_INTEGRITY` после установки
абсолютного `settings.json` (активный зашивает относительную Stop-строку).

### settings.json
Команды всех трёх хуков используют `$CLAUDE_PROJECT_DIR`-абсолютные пути
(`node "$CLAUDE_PROJECT_DIR/tools/quality-gate.mjs"` и т.п.). Прежние cwd-относительные
`node tools/…` не запускались, когда Stop срабатывал с cwd = `frontend/` (аудит 3).

## Принципиальная граница (не решается внутри репозитория)

Текстовый hook не может остановить команду, которая **не упоминает** защищённый путь:
конкатенация строк во время выполнения, самозаписанный скрипт-помощник
(`node evil.mjs`, где путь строится внутри), запись через вспомогательный процесс.
Продемонстрированные конкретные обходы закрыты, но класс «неназывающих» команд —
нет. Для надёжной (механической) защиты требуются внешние механизмы:
- managed permissions / sandbox: запрет Bash-записи вне разрешённых каталогов
  на уровне окружения агента, а не репозитория;
- удалённый origin с protected branch: required status checks
  (`.github/workflows/quality-gates.yml` — все джобы, push на `main` и `master`) +
  CODEOWNERS (теперь покрывает `/tools/full-gate.mjs`, `/gate.ps1`, `/.claude/`,
  `/database/verify-invariants.sql`, `/.github/`) — тогда «истиной» становится ветка,
  а не рабочая копия.
