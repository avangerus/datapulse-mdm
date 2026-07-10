# Предлагаемые замены замороженных poka-yoke артефактов

Файлы `tools/quality-gate.mjs`, `tools/full-gate.mjs`, `tools/render-contracts.mjs`,
`tools/migration-checksum.mjs`, `tools/e2e-phase1.mjs`, `database/verify-invariants.sql`,
`tools/probes-v14.sql`, `tools/probe-runner.mjs`, `tools/probe-concurrency.mjs`,
`.claude/settings.json` и `.claude/hooks/**` заморожены pre-tool-хуком: агент не может
изменить их сам (в том числе через Bash). Замена выполняется только человеком.

## Шаг 0 — ОБЯЗАТЕЛЬНО: проверить бандл перед установкой

```
node tools/proposed/verify-bundle.mjs
```

Скрипт проверяет ДВЕ вещи и печатает чеклист по каждому файлу бандла:

1. рабочее дерево git чистое на HEAD (`git status --porcelain` пусто) — установка
   поверх грязного дерева делает установку неаудируемой/необратимой;
2. sha256 каждого файла `tools/proposed/*` совпадает с манифестом, зашитым внутри
   `verify-bundle.mjs` в момент финализации набора.

Любое несовпадение или грязное дерево — exit-код ненулевой; установка ДОЛЖНА быть
отменена, а набор — пере-ревьюирован, прежде чем копировать файлы ниже.

## Как применить — ОДНА операция из ПЯТИ файлов

Установка атомарна: `settings.json`, `pre-tool.mjs`, `full-gate.mjs` и `quality-gate.mjs`
копируются вместе (`verify-bundle.mjs` и сам `README.md` остаются в `tools/proposed/` —
это инструменты ревью/установки, а не часть активного гейта). Копирование только части
оставляет гейт `HOOK_INTEGRITY` (и, с аудита-5, `MANDATORY_STAGES`) красным — это
намеренный tripwire (см. ниже).

Вручную, вне Claude Code (или из терминала, не управляемого хуками):

```
node tools\proposed\verify-bundle.mjs
copy tools\proposed\settings.json    .claude\settings.json
copy tools\proposed\pre-tool.mjs     .claude\hooks\pre-tool.mjs
copy tools\proposed\full-gate.mjs    tools\full-gate.mjs
copy tools\proposed\quality-gate.mjs tools\quality-gate.mjs
```

| Файл-источник (`tools/proposed/…`) | Заменяет (активный путь) |
|---|---|
| `settings.json` | `.claude/settings.json` |
| `pre-tool.mjs` | `.claude/hooks/pre-tool.mjs` |
| `full-gate.mjs` | `tools/full-gate.mjs` |
| `quality-gate.mjs` | `tools/quality-gate.mjs` |
| `verify-bundle.mjs`, `README.md` | не копируются — вспомогательные, для ревью/установки |

Затем `node tools/quality-gate.mjs` — все гейты, включая `HOOK_INTEGRITY` и
`MANDATORY_STAGES`, должны остаться зелёными (проверено копированием набора в отдельный
checkout: единственный красный гейт — `GIT`, из-за отсутствия `.git` в scratch-каталоге).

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
2. **Сериализация прогонов и освобождение lock'а:** эксклюзивный lock-файл в TEMP с
   PID владельца. Ошибочный прогон устанавливает `process.exitCode` (не
   `process.exit`), поэтому `finally` и обработчик `exit` выполняются и lock снимается;
   lock, оставленный мёртвым процессом, переиспользуется однократно (аудит 3: прежний
   `process.exit(1)` в catch оставлял вечный lock).
3. **Аудит-5 — только сериализация, БЕЗ усыновления чужого результата:** прежняя
   версия (аудит 4) ждущего прогона могла прочитать `resultFile` конкурента и выйти с
   его PASS/FAIL, ни разу не выполнив ни одной стадии сама — это и есть дыра, которую
   закрывает аудит-5. Теперь `resultFile`/`readResult`/`writeResult` удалены целиком:
   ждущий прогон блокируется, пока держатель не освободит lock, затем **сам** пытается
   взять lock и **сам** выполняет полный gate — чужой PASS никогда не усыновляется.
4. **Аудит-5 — точный teardown по сигналу:** `activeResources` фиксирует ТОЧНО то, что
   создал этот прогон — `{ composeFiles, env, projectName }` для compose-стека и/или
   `dbContainerName` для одноразового контейнера БД — по мере того, как стадии их
   создают/освобождают. SIGINT/SIGTERM убирают только это: `docker compose -p
   <project> -f <files> down -v --remove-orphans` и/или `docker rm -f
   <dbContainerName>`; никакого wildcard-teardown, который мог бы задеть чужой стек.
5. **Аудит-5 — новая стадия 5/7 «probes»:** после чистой БД (миграции + инварианты,
   стадия 4/7) запускаются `node tools/probe-runner.mjs` и
   `node tools/probe-concurrency.mjs` как обычные подпроцессы, БЕЗ БД от этого gate.
   По исходнику `tools/probe-concurrency.mjs` подтверждено: он сам поднимает
   одноразовый Postgres (`startDatabase()`, полная миграция), сам его сносит
   (`stopDatabase()`) — и, судя по шапке файла («потребляется
   `tools/probe-runner.mjs`»), `probe-runner.mjs` следует тому же самодостаточному
   паттерну. `tools/probes-v14.sql` секционирован (`-v section=...`) и role-aware
   (app_runtime / app_worker); каждую секцию под нужной ролью запускает сам
   `probe-runner.mjs`, а барьерные пробы 1-4 (два конкурентных сеанса на advisory
   lock) — сам `probe-concurrency.mjs`. Ненулевой код выхода любого из них
   проваливает gate.
6. **Стадия 7/7 — E2E:** полный 16-шаговый сценарий приёмки (`tools/e2e-phase1.mjs`)
   включён в тот же gate, а не выполняется отдельно вручную.

Допущение аудита-5 (задокументировано в самом файле): `tools/probe-runner.mjs` и
`tools/probe-concurrency.mjs` строит параллельно другой воркер и их код здесь не виден.
Стадия probes передаёт имя одноразового контейнера и через `argv[2]`, и через
`env.PROBE_DB_CONTAINER`, и (для совместимости со старым `tools/probe-concurrency.sh`)
пишет `CID=<container>` в файл `probe_cid` во временном каталоге. Контракт по кодам
возврата (ненулевой = fail) не зависит от того, каким из этих способов скрипты на
самом деле получают имя контейнера.

### pre-tool.mjs
Корень репозитория берётся из `import.meta.dirname` (а не из cwd процесса), поэтому
`Edit`/`Write` с `cwd=frontend` больше не обходит проверки миграций/frozen-артефактов.
Расширен frozen-набор: добавлены `tools/e2e-phase1.mjs`, `tools/migration-checksum.mjs`,
`database/verify-invariants.sql` и (аудит-5) `tools/probes-v14.sql`,
`tools/probe-runner.mjs`, `tools/probe-concurrency.mjs`. Bash-команды, упоминающие
защищённый артефакт, проверяются **allowlist'ом**. Закрыты продемонстрированные
аудитами 3–4 обходы:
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

Аудит-5 добавляет:
- **каноническое разрешение пути:** каждый путь-кандидат прогоняется через
  `fs.realpathSync`, когда цель существует (это снимает обход через симлинк/junction/
  `..`), и case-fold на win32 (NTFS/ReFS регистронезависимы — `Tools\Full-Gate.MJS`
  не должен обойти проверку);
- **относительный путь проверяется от ДВУХ баз** — от корня репозитория и от cwd,
  который прислал хук, — так что ни одна база сама по себе не может протащить
  относительный путь мимо проверки;
- **Bash-allowlist для чтения защищённых файлов убран целиком:** ни `cat`/`type`,
  ни `git diff`/`status`/`log`/`show` с именем защищённого файла больше не разрешены
  — чтение только через инструмент Read. Остаётся ТОЛЬКО EXEC-форма для инструментов
  самого gate (`quality-gate`/`full-gate`/`render-contracts`/`migration-checksum`/
  `probe-runner`/`probe-concurrency`), иначе сам gate было бы нечем запустить.

### quality-gate.mjs
Копия активного gate, отличается `gateHookIntegrity`: сверяет **абсолютные**
`$CLAUDE_PROJECT_DIR`-команды всех трёх хуков (совпадают с `settings.json`) и требует
маркеры защиты `e2e-phase1.mjs` / `migration-checksum.mjs` / `verify-invariants.sql` /
(аудит-5) `probes-v14.sql` / `probe-runner.mjs` / `probe-concurrency.mjs` в
`pre-tool.mjs`. Без него активный gate падал бы на `HOOK_INTEGRITY` после установки
абсолютного `settings.json` (активный зашивает относительную Stop-строку).

Аудит-5 добавляет `gateMandatoryStagesPresent` (`MANDATORY_STAGES`): грепает
установленный `tools/full-gate.mjs` и требует, чтобы `tools/e2e-phase1.mjs`,
`tools/probe-runner.mjs` и `tools/probe-concurrency.mjs` были реальными целями
`run`/`spawnSync`/`spawn`/`execFileSync` (в одном `;`-statement с вызовом спауна), а не
просто упомянуты в комментарии. Это tripwire против тихого удаления обязательной
стадии в будущем.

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
