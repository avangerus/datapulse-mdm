# Предлагаемые замены замороженных poka-yoke артефактов

Файлы `tools/quality-gate.mjs`, `tools/full-gate.mjs`, `tools/render-contracts.mjs`,
`tools/migration-checksum.mjs`, `tools/e2e-phase1.mjs`, `database/verify-invariants.sql`,
`tools/probes-v14.sql`, `tools/probes-v15.sql`, `tools/probes-v16.sql`,
`tools/probe-runner.mjs`, `tools/probe-concurrency.mjs`, `tools/upgrade-probe.mjs`,
`.claude/settings.json` и `.claude/hooks/**` заморожены pre-tool-хуком: агент не может
изменить их сам (в том числе через Bash). Замена выполняется только человеком.

## Шаг 0 — ОБЯЗАТЕЛЬНО: проверить бандл перед установкой

Аудит-6 (требование 8) добавляет ОБЯЗАТЕЛЬНЫЙ аргумент — SHA коммита, который
прошёл ревью вне этого инструмента (человеком, вне Claude Code):

```
node tools/proposed/verify-bundle.mjs <reviewed-HEAD-sha>
```

Например, если ревью прошло на коммите `1a2b3c4d...` (полный 40-символьный SHA):

```
node tools/proposed/verify-bundle.mjs 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b
```

Скрипт проверяет ТРИ вещи и печатает чеклист по каждой:

1. **(аудит-6)** `git rev-parse HEAD` совпадает с переданным `<reviewed-HEAD-sha>` —
   установка возможна ТОЛЬКО на тот самый коммит, который был проревьюирован
   вне-полосно; чистое дерево на НЕ том коммите — всё равно отказ;
2. рабочее дерево git чистое на HEAD (`git status --porcelain` пусто) — установка
   поверх грязного дерева делает установку неаудируемой/необратимой;
3. sha256 каждого файла `tools/proposed/*` совпадает с манифестом, зашитым внутри
   `verify-bundle.mjs` в момент финализации набора.

Любое несовпадение (включая отсутствие или неверный формат SHA-аргумента) или
грязное дерево — exit-код ненулевой; установка ДОЛЖНА быть отменена, а набор —
пере-ревьюирован, прежде чем копировать файлы ниже.

## Как применить — ОДНА проверяемая операция (журналируемая транзакция с восстановлением)

Раньше здесь была последовательность `copy`-команд. Она **не атомарна**: прерывание между
копированиями оставляет активный гейт в полу-установленном состоянии. P3-I2-R10 заменяет её
одной **журналируемой crash-safe транзакцией**. Вручную, вне Claude Code (скрипт пишет
замороженные цели — терминал не должен управляться хуками):

```
node tools\proposed\install-bundle.mjs <reviewed-HEAD-sha>
```

`install-bundle.mjs` — durable-транзакция, исход которой **всегда** либо полностью исходное
состояние, либо явный `RECOVERY_REQUIRED`; никогда не смешанный/полу-установленный гейт:

1. **recover-first** — при старте, если найден незакрытый журнал предыдущего (аварийно убитого)
   прогона, сначала восстанавливается исходное состояние из его резервных копий, и только потом
   возможна новая установка.
2. **verify + sealed source snapshot** — общий verifier проверяет `reviewed-commit == HEAD`, чистое
   дерево и sha-манифест, затем сохраняет под `.git/` точные проверенные байты. Перед каждым
   `atomic install` installer повторно хеширует именно этот buffer против того же manifest и копирует
   его; он **не** перечитывает изменяемый `tools/proposed/*` после verify. При неудаче НИЧЕГО не трогает.
3. **journal + backup под `.git`** — до первой записи каждая цель (её исходные байты `sha256` и
   режим) сохраняется в резервную копию и в журнал `.git/datapulse-bundle-install.journal.json`;
   оба переживают убийство процесса.
4. **atomic install** — каждый файл заменяется атомарно (temp в том же каталоге → `fsync` →
   `rename` поверх цели). `quality-gate.mjs` устанавливается **первым**: пока журнал не закрыт,
   обычный `node tools/quality-gate.mjs` (и full-gate, и Stop-хук) **красный** (гейт
   `INSTALL_JOURNAL`) — так прерванная установка fail-closed.
5. **post-verify по nonce** — запускается свежеустановленный `tools/quality-gate.mjs` с
   транзакционным `INSTALL_TX_NONCE` (единственный запуск, которому разрешено пройти при открытом
   журнале); он обязан выйти 0 (все гейты зелёные, включая `HOOK_INTEGRITY` / `MANDATORY_STAGES` /
   `NUMERIC_BOUNDARY` / `INSTALL_JOURNAL`).
6. **commit / rollback c барьером** — при успехе журнал и резервные копии удаляются. При любой ошибке
   (сбой копирования, незелёный post-verify, `SIGINT`/`SIGTERM`) выполняется идемпотентный откат за
   **commit barrier** (продолжение R10): (0) до ПЕРВОГО restore каждая резервная копия обязана
   существовать и совпасть по `sha256` с записанным оригиналом — иначе НИЧЕГО не восстанавливается и
   journal-aware `quality-gate` остаётся активным; (1) все цели, КРОМЕ `quality-gate.mjs`,
   восстанавливаются и hash-проверяются с остановкой на первой ошибке — старый (journal-unaware)
   `quality-gate` при любой ошибке НЕ восстанавливается; (2) старый `quality-gate` — **последним**,
   только после успешной проверки всех остальных original-hash'ей; (3) затем повторно сверяется ВЕСЬ
   original-набор. Только после полного совпадения журнал/копии удаляются и печатается
   `rollback complete`. На любом сбое барьера журнал и копии СОХРАНЯЮТСЯ, печатается
   `RECOVERY_REQUIRED`, новая установка запрещена, `rollback complete` НЕ печатается — и, поскольку
   активным остаётся journal-aware `quality-gate`, обычный прогон гейта над смешанным деревом
   гарантированно красный (`INSTALL_JOURNAL`).

Существующий повреждённый/неразбираемый журнал не считается отсутствующим: installer не пытается
угадать recovery и не начинает новую установку. Сначала человек должен подтвердить/восстановить
активные файлы и удалить журнал; до этого операция завершится fail-closed.

Установка также захватывает общий `TEMP/datapulse-full-gate.lock` в том же формате, что и
`full-gate-runner.mjs`: живой full-gate или другая установка блокируют операцию, а stale-lock
открывает fail-closed ошибку и требует ручной проверки/удаления после подтверждения владельца.
Автоматическое delete/reacquire не используется: поэтому byte-swap не может пересечься с доказательством,
которое ещё выполняется на прежнем наборе файлов.

После успеха — `node tools/full-gate.mjs` для полного доказательства обязательных стадий (включая
receipt-проверку numeric-corpus), затем закоммитить установленные файлы. Этот README и bundle
являются только **proposed**: они не изменяют active CI или active full-gate и не заявляют их
принуждение до явной человеческой установки и независимой проверки.

| Файл-источник (`tools/proposed/…`) | Заменяет (активный путь) |
|---|---|
| `quality-gate.mjs` | `tools/quality-gate.mjs` (ставится первым / откатывается последним) |
| `settings.json` | `.claude/settings.json` |
| `pre-tool.mjs` | `.claude/hooks/pre-tool.mjs` |
| `full-gate.mjs` | `tools/full-gate.mjs` (минимальный trust-root: пин + spawn) |
| `full-gate-runner.mjs` | `tools/full-gate-runner.mjs` (C4: внутренний runner — вся оркестрация + observer) |
| `e2e-phase1.mjs` | `tools/e2e-phase1.mjs` |
| `delivery-v0030-upgrade.mjs` | `tools/delivery-v0030-upgrade.mjs` (byte-identical dependency child-proof verifier) |
| `delivery-v0034-upgrade.mjs` | `tools/delivery-v0034-upgrade.mjs` (bounded-GC child-proof oracle) |
| `ops-v0039-upgrade.mjs` | `tools/ops-v0039-upgrade.mjs` (correct V0001..V0038 populated-upgrade oracle) |
| `delivery-v0040-upgrade.mjs` | `tools/delivery-v0040-upgrade.mjs` (retry/quarantine/redrive child-proof oracle; V0041 checkpoint is observed before V0042) |
| `install-bundle.mjs`, `verify-bundle.mjs`, `README.md` | не копируются — вспомогательные, для установки/ревью |

Активные (не в `tools/proposed/`, но защищаемые pre-tool'ом) участники numeric-гейта —
`tools/numeric-boundary-corpus.mjs` и `tools/numeric-golden-vectors.json` — уже в репозитории и
не входят в bundle-replacement.

Проверено установкой bundle в отдельный disposable clone: `node tools/full-gate.mjs` — все гейты
зелёные (включая `numeric-corpus`-receipt); все negative/fault-пробы воспроизводимо красные.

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
   lock, оставленный мёртвым процессом, диагностируется как stale и требует ручной проверки/удаления
   (автоматический reclaim оставлял delete/reacquire race между конкурирующими процессами).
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

### Аудит-6 — что добавлено сверх аудита-5

**full-gate.mjs:**
1. **TCP-only pg_isready (требование 1):** проба готовности временной БД стадии
   4/7 теперь `pg_isready -h 127.0.0.1 -p 5432 -U postgres -d datapulse` —
   явный порт, а не только хост, чтобы готовность подтверждал именно TCP-слушатель
   (тот, которым реально пользуется приложение), а не unix-socket. Стадия probes
   (5/7) БД для проб не поднимает сама — это делают `tools/probe-runner.mjs` /
   `tools/probe-concurrency.mjs` (активные файлы, вне этого набора); их
   собственная TCP-проба готовности вне зоны действия этого бандла.
2. **Самоочистка startThrowawayPostgres при любой ошибке (требование 2):** имя
   контейнера фиксируется сразу после `docker run`; всё, что происходит дальше
   (цикл готовности/таймаут), обёрнуто в собственные `try/catch` этой функции,
   которые выполняют `docker rm -f <container>` и перебрасывают ошибку дальше —
   функция никогда не полагается на `finally` вызывающей стороны. `finally` в
   `stageDatabase()` остаётся вторым (избыточным) слоем на случай ошибки миграций
   /verify уже ПОСЛЕ успешного старта контейнера.
3. **Родитель отслеживает ресурсы стадий probes/e2e (требование 3):**
   `activeResources` расширен полем `dbContainerNamePrefixes` — список ПРЕФИКСОВ
   имён контейнеров (не точных имён — этот процесс не создаёт и не знает точное
   имя одноразовой БД `tools/probe-runner.mjs`/`tools/probe-concurrency.mjs`).
   На стадии 5/7 (`probes`) регистрируется префикс `probe-v14-db-` (подтверждено
   исходником `tools/probe-concurrency.mjs`'s `startDatabase()`); при
   SIGINT/SIGTERM `teardownActiveResources()` дополнительно делает
   `docker ps -a --filter name=<prefix>` + `docker rm -f` для каждого найденного
   контейнера — best-effort зачистка чужого (дочернего) ресурса. Стадия e2e (7/7)
   уже с аудита-5 регистрирует свой compose-проект `datapulse-e2e` в
   `activeResources.compose` — без изменений.
4. **releaseLock проверяет владельца строго (требование 4):** удаление
   lock-файла теперь ЧИСТЫЙ allow-list: файл удаляется, ТОЛЬКО если он читается
   и содержит именно `uuid` этого процесса. Раньше при нечитаемом/пустом токене
   код тоже переходил к удалению (только явное несовпадение `uuid` останавливало
   удаление) — теперь ЛЮБОЕ несовпадение или нечитаемость означает "не трогать".
   Безусловного `rmSync` больше нет ни при каких обстоятельствах.
5. **Рантайм-расписки вместо grep для MANDATORY_STAGES (требование 7):** каждый
   прогон получает `runId` (`randomUUID()`) и файл расписок
   `<tmp>/datapulse-full-gate-receipts-<runId>.json`. Стадии `probes` (после
   `probe-runner.mjs`), `probe-concurrency` (после `probe-concurrency.mjs`) и
   `e2e` (после `e2e-phase1.mjs`) добавляют в него запись `{stage, runId, pid,
   timestamp}` сразу по завершении. После успеха ВСЕХ 7 стадий gate повторно
   вызывает `node tools/quality-gate.mjs` с `FULL_GATE_RUN_ID=<runId>` в
   окружении — это заставляет `MANDATORY_STAGES` в quality-gate.mjs прочитать
   расписки именно этого прогона и подтвердить, что все три обязательные стадии
   реально выполнились. Файл расписок удаляется в финальном `finally`
   независимо от исхода. Стадия 1/7 (`policy`, самый первый вызов
   `quality-gate.mjs`) НЕ передаёт `FULL_GATE_RUN_ID` — на этот момент расписок
   ещё не существует (стадии probes/e2e ещё не выполнялись), поэтому там
   намеренно работает только структурная (grep) проверка.

**pre-tool.mjs:**
6. **Lock-файл full-gate под защитой (требование 5):** имя
   `datapulse-full-gate.lock` (фиксированное, из `os.tmpdir()`) добавлено и в
   canonical-путь-проверку для `Edit`/`Write` (`lockFileAbs`, разрешается
   напрямую от `tmpdir()`, а не от `HOOK_ROOT` — файл лежит вне репозитория), и
   в `PROTECTED_NAME_PATTERN` для Bash — так что `>`/`tee`/`rm`/`sed -i`/`cp`/
   `mv`/`Set-Content`/`Remove-Item`, нацеленные на lock-файл, отклоняются тем же
   allowlist-механизмом, что и остальные замороженные артефакты. Lock-файлом
   управляет только собственный acquire/release `full-gate.mjs`.

**quality-gate.mjs:**
7. **gateAutomation требует все 7 джобов + точные команды (требование 6):**
   раньше проверялись только 4 маркера джобов (`policy:`, `backend:`,
   `database:`, `containers:`); теперь — все 7 из
   `.github/workflows/quality-gates.yml` (`policy:`, `backend:`, `database:`,
   `probes:`, `containers:`, `compose-smoke:`, `e2e:`), а также точные
   обязательные команды: `node tools/quality-gate.mjs`,
   `node tools/probe-runner.mjs`, `node tools/probe-concurrency.mjs`,
   `node tools/e2e-phase1.mjs` и применение `-f database/verify-invariants.sql`.
   Отсутствие любого джоба или команды — красный `AUTOMATION` (защита от
   тихого ослабления CI).
8. **gateMandatoryStagesPresent — рантайм-расписки, не только grep (требование
   7):** структурная проверка (реальный вызов `run`/`spawnSync`/... на
   `tools/e2e-phase1.mjs`/`tools/probe-runner.mjs`/`tools/probe-concurrency.mjs`
   в исходнике `tools/full-gate.mjs`) сохранена как tripwire, но САМА ПО СЕБЕ
   больше не считается доказательством исполнения. Если в окружении есть
   `FULL_GATE_RUN_ID` (его передаёт только сам `full-gate.mjs`, один раз, после
   успеха всех своих 7 стадий), гейт читает файл расписок этого `runId` из
   `<tmp>/datapulse-full-gate-receipts-<runId>.json` и требует расписку для
   каждой из трёх обязательных стадий (`probes`, `probe-concurrency`, `e2e`).
   Без `FULL_GATE_RUN_ID` (статический вызов — например, из PostToolUse-хука
   или человеком напрямую) гейт явно печатает `NOTE`, что может выполнить
   только структурную проверку, а авторитетная — расписочная — происходит
   только внутри прогона `full-gate.mjs`.

**verify-bundle.mjs:**
9. **Установка привязана к прошедшему ревью коммиту (требование 8):** скрипт
   теперь ОБЯЗАН получить `<expected-HEAD-sha>` первым аргументом (полный
   40-символьный hex SHA) и сверяет его с `git rev-parse HEAD`; при отсутствии
   аргумента, неверном формате или несовпадении с HEAD — отказ (`failed = true`),
   независимо от чистоты дерева. Так человек может установить набор ТОЛЬКО на
   тот самый коммит, который был проревьюирован вне инструмента. См. новую
   команду установки в Шаге 0.

### Аудит-7 — что добавлено сверх аудита-6

**pre-tool.mjs, quality-gate.mjs, README.md:**
1. **`tools/probes-v15.sql` и `tools/probes-v16.sql` заморожены (требование 4):**
   раньше только `tools/probes-v14.sql` был в `PROTECTED_PATHS` /
   `PROTECTED_NAME_PATTERN` (pre-tool.mjs), в маркерах `gateHookIntegrity`
   (quality-gate.mjs) и в списке этого README — v15/v16 можно было свободно
   редактировать. Оба файла добавлены во все три места.

**pre-tool.mjs:**
2. **`canonicalize()` разрешает несуществующий путь через ближайшего
   существующего предка (требование 5e):** раньше, если точная цель ещё не
   существовала, проверка целиком откатывалась на синтаксический `resolve()`
   без единого `realpathSync` — так что symlink/junction-предок каталога
   (например, при `Write`, создающем новый файл внутри junction'а на защищённый
   каталог) никогда не разрешался. Теперь путь поднимается вверх до ближайшего
   существующего предка, разрешает ЕГО через `realpathSync`, и дописывает
   оставшиеся (ещё не существующие) сегменты обратно.
3. **Защита от hardlink-алиасов (требование 5e):** для каждого существующего
   защищённого файла захватывается идентичность `{dev, ino}` (`statSync`).
   `isProtectedPath` теперь также сравнивает `{dev, ino}` кандидата с этим
   набором — hardlink под незащищённым именем, указывающий на тот же inode,
   что и защищённый файл, теперь отклоняется, хотя строковое сравнение путей
   его не поймало бы (у hardlink'а нет "цели" symlink'а — его собственный
   `realpathSync` возвращает его же путь).

**full-gate.mjs:**
4. **Teardown-safe compose env для стадии e2e (требование 5a):**
   `activeResources.compose.env` для `stageE2E()` был просто `process.env` —
   но `tools/e2e-phase1.mjs` генерирует `POSTGRES_PASSWORD` /
   `APP_DB_PASSWORD` / `OIDC_ISSUER_URI` / `E2E_JWKS_DIR` сам, внутри
   СОБСТВЕННОГО процесса, и этот гейт (отдельный процесс) не может увидеть эти
   значения. Сигнал во время этой стадии приводил к падению `docker compose
   ... down` на обязательных (`:?`) интерполяциях и не убирал стек. Теперь
   `stageE2E()` собирает teardown-only мердж с плейсхолдерами для каждой
   переменной, которую требуют compose-файлы (`down` не зависит от РЕАЛЬНЫХ
   значений — только от того, что интерполяция разрешима).
5. **Namespace для контейнеров стадии probes ограничен этим прогоном
   (требование 5b):** фиксированный префикс `probe-v14-db-` из аудита-6
   подметал ЛЮБОЙ контейнер с этим именем, включая контейнеры чужого
   параллельного прогона. Теперь `stageProbes()` генерирует
   `probe-<runId>-` из своего `runId` и передаёт его обоим probe-детям через
   `PROBE_CONTAINER_NAMESPACE`; `tools/probe-concurrency.mjs`'s
   `startDatabase()` учитывает эту переменную (с тем же старым префиксом по
   умолчанию — самостоятельный/CI-запуск не меняется).
6. **Пробный child гейта отслеживается и убивается по сигналу (требование
   5c):** `stageProbes()` использовал синхронный `run()`/`spawnSync()`,
   который не даёт доступа к child, пока тот выполняется — сигнал во время
   этой (самой долгой) стадии оставлял ребёнка сиротой. Теперь используется
   `runTracked()` — асинхронный `spawn()`, чей live `ChildProcess` пишется в
   `activeResources.child`; обработчик `SIGINT`/`SIGTERM` убивает его ПЕРЕД
   остальным teardown'ом. Вызов остаётся await'нутым, как и раньше.
7. **Расписки привязаны к HMAC (требование 5d):** одно лишь наличие записи
   `{stage, runId, pid, timestamp}` — самоподписанное и подделываемое любым,
   кто может писать в OS temp dir. Теперь при старте прогона генерируется
   случайный `runSecret`; каждая расписка несёт `HMAC-SHA256` над
   `"<stage>:<runId>"` на этом секрете, а сам секрет передаётся в
   `tools/quality-gate.mjs` ТОЛЬКО через `FULL_GATE_RUN_SECRET`, один раз,
   вместе с `FULL_GATE_RUN_ID`, в `verifyMandatoryStageReceipts()`.
8. **Lock ограничен по времени, не только по liveness (требование 5f):**
   lock, чей `pid`-владелец жив, но чей `createdAt` старше ~45-минутного
   потолка прогона, считается протухшим и fail-closed требует ручной проверки/удаления —
   автоматический reclaim запрещён из-за delete/reacquire race и риска переиспользования PID.
   Allow-list владельца в `releaseLock()` не менялся.

**quality-gate.mjs:**
9. **`gateMandatoryStagesPresent` проверяет HMAC, не только наличие
   (требование 5d):** структурная проверка (реальный `run`/`spawnSync`/...
   вызов на все три обязательные цели в исходнике `tools/full-gate.mjs`)
   остаётся обязательной И ДОПОЛНИТЕЛЬНО к ней — расписка для стадии
   засчитывается только если её `hmac` совпадает (через
   `crypto.timingSafeEqual`) с `HMAC-SHA256("<stage>:<runId>", secret)`, где
   `secret` берётся из `FULL_GATE_RUN_SECRET`. Если `FULL_GATE_RUN_ID` передан
   без `FULL_GATE_RUN_SECRET` — гейт красный. Расписки без валидного HMAC
   (и тем более без структурного доказательства) никогда не проходят гейт.

**tools/probe-concurrency.mjs (активный файл, минимально отредактирован для 5b):**
10. `startDatabase()` теперь читает `process.env.PROBE_CONTAINER_NAMESPACE`
    (с фолбэком на прежний фиксированный префикс `probe-v14-db-`), так что имя
    контейнера можно ограничить конкретным прогоном без изменения поведения
    самостоятельного/CI-запуска. `tools/probe-runner.mjs` не меняется — он
    сам не именует контейнеры, а полагается на `startDatabase()` из
    `probe-concurrency.mjs`.

### Аудит-8 — что добавлено сверх аудита-7

**tools/upgrade-probe.mjs (новый файл, замороженный как остальные пробы; аудит-9
закрыл два false-positive в этом пробе — см. пункты 5/8/9 ниже):**
1. **Migration-UPGRADE FROZEN ORACLE (требование 3), 10 шагов:** самодостаточный
   пробный скрипт строит одноразовый `postgres:18.4-alpine3.23`, применяет
   ТОЛЬКО `V0001..V0015`, сеет вживую две легаси golden-версии (A — с
   `manual_override=true` без immutable `override_id`, ambiguous, плюс реальная
   `entity_membership`, как у настоящего легаси-мастера; B — с двумя различными
   source-авторами и `change-request`-origin, provable), затем живьём применяет
   `V0016` и `V0017` и требует их exit-код 0 на УЖЕ ЗАПОЛНЕННОЙ базе (шаги 1-3) —
   это и есть проверяемый факт (апгрейд не падает на реальных легаси-данных).
   Шаг 4 проверяет карантин + backfill-классификацию (A в
   `mdm_audit.golden_version_quarantine`, 0 строк author-set; B не в карантине,
   точный набор авторов). **Шаг 5 (аудит-9, закрывает false-positive #1):**
   реальный superuser-INSERT НОВОЙ строки `attribute_provenance`
   (`manual_override=true`, `override_id=NULL`) обязан быть отклонён РОВНО с
   SQLSTATE `23514` И именем нарушенного constraint'а
   `attribute_provenance_override_presence` — доказывает, что V0016's `NOT
   VALID` CHECK по-прежнему принудительно применяется к каждой НОВОЙ строке,
   хотя он не был провалидирован против уже существующих легаси-строк. Шаг 6:
   LIVE-вызов `mdm_api.record_lifecycle_approval` через `app_runtime` на
   карантинной версии A получает `42501 "is quarantined pending
   recalculation"`, а тот же вызов на B — НЕ эту ошибку. Шаг 7: реальная
   рекалькуляция (`calculate_golden_record`, 13-арг обёртка) снимает карантин с
   новой версии (author-set записан, карантина нет). **Шаг 8 (аудит-9,
   закрывает false-positive #2 — версия A):** публикуется РЕАЛЬНАЯ модель
   `supplier` (переход `draft->published`, approval-политика `data_steward`,
   без блокирующих guard'ов), независимый ревьюер `reviewer-ind` (НЕ из
   author-set рекалькулированной версии) реально вызывает
   `record_lifecycle_approval` и получает УСПЕХ (uuid, SQLSTATE `00000`, явно
   НЕ `22023`/`42501`), затем независимый исполнитель `executor-ind` реально
   вызывает `transition_lifecycle` — тоже УСПЕХ — и итоговая
   `golden_record_version.lifecycle_state` действительно равна `'published'`.
   Старое утверждение доказывало только "не в карантине" и что lifecycle-вызов
   падает с `22023` (нет опубликованной модели) — теперь доказан настоящий
   успешный approval+transition. **Шаг 9 (аудит-9, версия B):** той же
   опубликованной моделью и той же независимой парой ревьюер/исполнитель
   доказывается настоящий успешный approval+transition над НЕТРОНУТОЙ
   исторической версией B (v1), тоже до `lifecycle_state='published'`. Шаг 10:
   нигде не появился выдуманный автор `'unknown'` и не осталось golden-версии
   без author-set И без карантина одновременно (permissive gap).
   Печатает `UPGRADE-PROBE: N/N PASS` (`N`=10) только если каждый шаг реально
   выполнился и ни один `22023`/`42501` не был засчитан как успех там, где
   требуется настоящий успех.

**full-gate.mjs:**
2. Новая стадия `stageUpgrade()` запускает `node tools/upgrade-probe.mjs` тем же
   паттерном, что и `stageProbes()` (`runTracked()` — трекаемый асинхронный
   `spawn()`, killable по SIGINT/SIGTERM; run-scoped `PROBE_CONTAINER_NAMESPACE`
   для safe-sweep только своих контейнеров; HMAC-расписка `"upgrade"` после
   завершения).

**quality-gate.mjs:**
3. `tools/upgrade-probe.mjs` добавлен в `requiredSpawnTargets`
   (`gateMandatoryStagesPresent`'s структурный tripwire) и `"upgrade"` — в
   `MANDATORY_STAGE_NAMES` (расписочная авторитетная проверка), и маркер
   `tools/upgrade-probe.mjs` — в список `gateHookIntegrity`.

**pre-tool.mjs, README.md:**
4. `tools/upgrade-probe.mjs` заморожен как остальные пробы: добавлен в
   `PROTECTED_PATHS` и `PROTECTED_NAME_PATTERN` (pre-tool.mjs) и в список этого
   README.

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

### e2e-phase1.mjs (P3-I2-R8)
Копия активного 16-шагового сценария приёмки + один финальный шаг: после
`outbox+audit` вызывается `runNumericBoundaryCorpus` из
`tools/numeric-boundary-corpus.mjs` против того же живого стека (реальный
HTTP → Jackson → validation → gateway → PostgreSQL → read-back, независимые
фиксированные векторы). Corpus бросает исключение — прерывая `main()`, из-за чего
HMAC-receipt стадии `e2e` не пишется и full-gate/CI падают громко — на любом из:
tampered/missing набор векторов, неожиданный 202/4xx, неверная категория отказа,
отсутствующий или округлённый read-back, side-effect для rejected-значения, либо
executed-id-set ≠ mandatory-set. Так corpus становится **обязательным** и в локальном
full-gate (стадия 7 `e2e`), и в CI e2e-job — без изменения других активных файлов.

Аудит-R8 добавляет в `quality-gate.mjs` структурный tripwire `gateNumericBoundaryWired`
(`NUMERIC_BOUNDARY`): установленный `tools/e2e-phase1.mjs` обязан **импортировать и
вызывать** `runNumericBoundaryCorpus`, а `tools/numeric-boundary-corpus.mjs` и
`tools/numeric-golden-vectors.json` — существовать; `pre-tool.mjs` защищает и runner, и
векторы от правок/удаления (маркеры проверяет `gateHookIntegrity`). Тихое удаление вызова
corpus или его файлов делает gate красным.

### P3-I2-R10 — что добавлено сверх R8/R9 (constraint Sol: наличие маркера/вызова ≠ доказательство)

**numeric-boundary-corpus.mjs / e2e-phase1.mjs / full-gate.mjs / quality-gate.mjs:**
1. **Runtime-proof completion receipt.** Только `runNumericBoundaryCorpus` и только после того, как
   исполненный set РОВНО равен `MANDATORY_IDS`, пишет completion-receipt (protocol, свежий challenge,
   `sha256` всего vector-oracle, точные executed-ids/count, `HMAC` на секрете вызывающего). `e2e`
   генерирует случайные path/challenge/secret (или берёт их из env от full-gate) и проверяет receipt
   ДО печати PASS. `full-gate` передаёт СВОИ значения, независимо проверяет receipt после `e2e` и
   только тогда пишет отдельную обязательную расписку стадии `numeric-corpus`. `MANDATORY_STAGES`
   требует и `e2e`, и `numeric-corpus`. Закомментированный / `if(false)` / застабленный
   (`{checks:25}`) вызов corpus не оставляет валидного receipt → и direct-e2e, и full-gate краснеют.
2. **Весь vector-oracle заморожен.** `quality-gate` (`NUMERIC_BOUNDARY`) зашивает `sha256` точных
   байтов всего `numeric-golden-vectors.json`; тот же digest входит в receipt. Согласованная замена
   любого вектора (raw/canonical/sha/readback, включая unicode-control) меняет байты → гейт красный.
3. **Живые parser-cases (счёт цифр).** Corpus и wired-mapper тест добавляют HTTP→DB кейсы:
   `0.`+999 дробных (1000 цифр) — accept + точный read-back (точка не считается); `0.`+1000 дробных
   (1001) — parser REJECT (дробные считаются); `<999>e+1` (1000 цифр) — accept (знак экспоненты не
   считается). Добавлены в `MANDATORY_IDS`.
4. **DB-effect oracle точный.** Для каждого single (в т.ч. reject) — tenant/source-scoped дельта
   `ingestion_batch` = 0. Bulk mixed проверяет derived-UUID ключи и РОВНО две расписки: append для
   `<base>|0`, reject для `<base>|reject|1`; ни одной для base и для failed-append `<base>|1`; в audit
   есть и `source-record.appended`, и `source-record.rejected`, в outbox — и `source-record.received.v1`,
   и `source-record.rejected.v1`.

**quality-gate.mjs — `HOOK_INTEGRITY` теперь ПОВЕДЕНЧЕСКИЙ:** гейт реально спаунит установленный
`.claude/hooks/pre-tool.mjs` с настоящим `PreToolUse`-JSON и проверяет решения: relative `Edit`
corpus → deny; absolute `Write` vectors → deny; Bash-write КАЖДОГО защищённого файла → deny; benign
control вне набора → allow; `settings`-matcher реально покрывает `Edit|Write|Bash`. Строки-маркеры,
комментарии и dead-arrays доказательством больше не считаются.

**install-bundle.mjs / quality-gate.mjs (`INSTALL_JOURNAL`):** installer — журналируемая транзакция
(журнал+копии под `.git`, per-file `fsync`+atomic-replace, `quality-gate` первым/последним, nonce-gated
post-verify, идемпотентный откат по сигналу, recover-first при leftover-журнале, `RECOVERY_REQUIRED`
при сбое restore). Новый гейт `INSTALL_JOURNAL` держит обычный прогон красным, пока журнал открыт,
кроме запуска с транзакционным nonce.

### P3-I2-R10, продолжение (после независимого REJECT 33b82bd) — два blocker'а той же матрицы

**A. Transactional binding bulk-receipts (`tools/numeric-boundary-corpus.mjs`):** corpus фиксирует
количество и точное МНОЖЕСТВО ingestion-receipt-ключей tenant'а до/после bulk: дельта РОВНО 2 и новые
ключи РОВНО {`<base>|0`, `<base>|reject|1`}; `result_id` каждого receipt обязан равняться id реально
созданного объекта — good `source_record_version` для append, `source_record_rejection` для reject, —
найденного по полному business identity (tenant + source_system + source_entity_type + external_id);
для base-ключа и failed-append `<base>|1` receipts нет. Дельта считается по ingestion-типам команд
(`append-source-record`/`reject-source-record`) — всему, что bulk-путь способен записать: асинхронный
outbox-воркер легитимно пишет в ту же таблицу ДРУГИЕ типы (`add-membership` на каждый ingest без
опубликованной модели — standalone-master путь MatchingHandler), поэтому «все типы разом» вокруг
запроса недетерминированы by design; SET-равенство новых ключей строго сильнее голого счётчика.

**B. Rollback commit barrier (`tools/proposed/install-bundle.mjs`):** см. пункт 6 выше — валидация
всех backups до первого restore (иначе restore-nothing + `RECOVERY_REQUIRED` при живом journal-aware
гейте), stop-on-first-error для non-gate целей, старый `quality-gate` строго последним, полная сверка
original-набора перед удалением журнала и печатью `rollback complete`. Fault-knobs для проб:
`INSTALL_FAULT=fail-restore-<basename>` и `INSTALL_FAULT=crash-before-gate-restore` (в дополнение к
`crash-after-copy-<n>`).

### P3-I3-S3a — что добавлено сверх R10 (delivery retention/reclaim mandatory-проводка)

По прецеденту Аудита-8 (обязательная стадия `upgrade` + заморозка её оракула):

**full-gate.mjs:**
1. Новая обязательная стадия `stageDeliveryUpgrade()` («5c/7 delivery-upgrade») запускает
   `node tools/delivery-v0030-upgrade.mjs` тем же паттерном, что `stageUpgrade()`: `runTracked()`
   (трекаемый асинхронный spawn, killable по SIGINT/SIGTERM), run-scoped
   `PROBE_CONTAINER_NAMESPACE` (проба чтит префикс — safe-sweep только своих контейнеров),
   HMAC-расписка `"delivery-upgrade"` после завершения. Оракул Keycloak-независим (только
   throwaway-Postgres), поэтому CI-совместим. Он доказывает: (фаза 1) чистая установка
   `V0001..V0031` даёт retention-поверхность с least privilege (janitor исполним ТОЛЬКО
   `app_worker`), неослабляемыми retention-knobs и каноническим определением current
   (`current_snapshot_id`/`ranked_ready_snapshots`); (фаза 2) НАПОЛНЕННАЯ V0029-база апгрейдится
   через V0030 — backfill пиннутой гарантии на каждый legacy READY snapshot при byte-identity
   остальных колонок, end-to-end reclaim с объяснимым RECLAIMED-tombstone (payload удалён,
   audit+outbox, защищённые новые поколения целы), child-delete guard переживает апгрейд;
   (фаза 3, C1) НАПОЛНЕННАЯ V0030-база апгрейдится через V0031 — слишком короткая пиннутая
   гарантия поднята ДО серверного floor, более длинная — byte-identical, config больше не
   ослабляется (18/18 mandatory-checks).
   C1: стадия больше НЕ самоаттестуется — ребёнок пишет собственную HMAC-расписку
   (challenge+secret рана, digest миграционного оракула V0029/V0030/V0031, точный состав
   18 mandatory-checks), и `stageDeliveryUpgrade()` записывает `"delivery-upgrade"` ТОЛЬКО
   после её верификации (`verifyDeliveryUpgradeReceipt`).

**quality-gate.mjs:**
2. `"delivery-upgrade"` — в `MANDATORY_STAGE_NAMES` (авторитетная расписочная проверка);
   `tools/delivery-v0030-upgrade.mjs` — в `requiredSpawnTargets` (структурный tripwire);
   `tools/delivery-v0030-upgrade.mjs` и `tools/delivery-reference-consumer.mjs` — в
   поведенческую deny-матрицу `gateHookIntegrity` (установленный pre-tool обязан ОТКАЗАТЬ
   Bash-записи каждого).
   C1: новый гейт `gateDeliveryUpgradeWired` (`DELIVERY_UPGRADE`) закрывает false-green
   структурного grep'а: sha256-пин самой пробы + comment-stripped проверки, что full-gate
   реально импортирует `verifyDeliveryUpgradeReceipt`, спавнит пробу через `runTracked`,
   передаёт ребёнку challenge/secret, верифицирует child-расписку и лишь затем пишет
   `appendReceipt("delivery-upgrade")` — закомментированный/заглушенный вызов, выпотрошенная
   проба или родительская саморасписка дают красный.

**pre-tool.mjs:**
3. `tools/delivery-v0030-upgrade.mjs` (замороженный оракул обязательной стадии) и
   `tools/delivery-reference-consumer.mjs` (reference consumer, чьи fail-closed
   byte-level/structural/start-window проверки — load-bearing delivery-доказательства; их
   distinguishing-статус доказан S3a mutation battery 6/6) добавлены в `PROTECTED_PATHS` и
   `PROTECTED_NAME_PATTERN`; их канонические single-line `node tools/<name>.mjs`-формы добавлены
   в Bash-allowlist (как probe-runner/probe-concurrency).

**Осознанные решения состава (зафиксированы, не упущения):**
- Staging-only суиты (`tools/delivery-s3a-acceptance.mjs`, `tools/delivery-s3a-mutation-battery.mjs`)
  в mandatory НЕ проведены и НЕ заморожены: им нужен живой Keycloak staging-стенд, которого нет ни в
  CI, ни в full-gate — та же граница, на которой уже стоят S1/S2 acceptance-суиты (прецедент S2).
- `node tools/delivery-v0030-upgrade.mjs` НЕ добавлен в required-run-commands `gateAutomation`:
  `.github/workflows/quality-gates.yml` заморожен и НЕ входит в install-транзакцию bundle, поэтому
  такое требование сделало бы post-verify свежеустановленного гейта красным до отдельной ручной
  правки CI → автоматический rollback установки. Прецедент тот же: `node tools/upgrade-probe.mjs`
  (Аудит-8) тоже не входит в required-run-commands — авторитетное принуждение обеих upgrade-проб
  живёт в mandatory-стадии full-gate с HMAC-распиской. Рекомендованная (необязательная для гейта)
  ручная правка CI: шаг `node tools/delivery-v0030-upgrade.mjs` в job `probes` рядом с
  `node tools/upgrade-probe.mjs`.

### P3-I3-S3a-C3 — честный root of trust child-proof + concurrent ACK-recovery mandatory-проводка

Независимая приёмка 38cbbfb выявила: child-proof **самоподписывается родителем**. `full-gate` сам
генерирует run-secret и run-challenge и передаёт их ребёнку; migration-oracle digest — чистая функция
файлов, `MANDATORY_CHECK_NAMES` — читаемая константа. Для симметричного HMAC verify-capability ≡
forge-capability: родитель вычисляет валидную расписку по формуле самого ребёнка и пишет её БЕЗ запуска
ребёнка — `verifyBarrierReceipt`/`verifyDeliveryUpgradeReceipt` возвращают `ok:true`. Расписка — не
якорь; якорь — **первичное наблюдение** внешнего frozen-runner'а над реальным spawn'ом.

**full-gate.mjs:**
1. Новый `runTrackedCapture` захватывает РЕАЛЬНЫЙ stdout ребёнка (не `stdio:"inherit"`). Общий
   `runChildProofStage(stage, probe, receipt, verify, env)` — единая OBSERVED-приёмка child-proof стадий:
   (a) захватывает реальный stdout; (b) требует строку первичного наблюдения ребёнка
   `<observeMark> <protocol> <observeNonce> <resultsDigest>` с nonce ЭТОГО прогона, который ребёнок печатает
   ТОЛЬКО после всех реальных проверок на живой throwaway-БД; (c) независимо верифицирует child-расписку;
   (d) пишет stage-расписку, ПРИВЯЗАННУЮ к proof. Расписка, вычисленная без реального spawn'а, не имеет
   наблюдаемой nonce-строки → стадия не принимается. `deliveryUpgradeReceipt`/`barrierReceipt`/
   новый `ackRecoveryReceipt` несут `observeNonce`/`observeMark`.
2. Новая ОБЯЗАТЕЛЬНАЯ стадия `stageAckRecovery()` (`5e/7 ack-recovery`) прогоняет
   `tools/delivery-ack-recovery-barrier.mjs` тем же OBSERVED-паттерном — детерминированная (pg_locks,
   без sleep) двухпроцессная проба durable pending-ack конкурентности reference consumer'а (только один
   install выигрывает на meta-lock, второй не перезаписывает; insert-only pending; compare-and-delete
   clear; durable same-key recovery через процессы).

**quality-gate.mjs:**
3. `gateChildProofObservation` (`CHILD_PROOF_OBSERVATION`): доказывает, что `runChildProofStage`
   несёт OBSERVED-дисциплину (captured stdout + требование observeNonce + verify + bound appendReceipt),
   а `runTrackedCapture` реально захватывает байты. Снятие наблюдения → красный.
4. `gateAckRecoveryWired` (`ACK_RECOVERY`) + `"ack-recovery"` в `MANDATORY_STAGE_NAMES`/`CHILD_PROOF_STAGES`;
   sha-пин `ACK_RECOVERY_PROBE_SHA256`. Общий `checkChildProofStage` требует ИМЕННО observed-вызов
   `runChildProofStage(<stage>, <probe>, <receiptVar>, <verifier>, childProofEnv(<receiptVar>, <envPrefix>, …))`
   с observeNonce/observeMark в конфиге — unobserved spawn / саморасписка / gutted-проба краснеют.
   `BARRIER_PROBE_SHA256`/`DELIVERY_UPGRADE_PROBE_SHA256` перепинены (оба файла получили observe-строку +
   digest покрыл V0033).
5. `gateChildProofForgeryEvidence` (`FORGERY_EVIDENCE`): committed `tools/delivery-gate-proof-mutation-battery.mjs`
   должен существовать, быть sha-пиннутым и содержать ТОЧНУЮ parent-forgery P1 (валидная расписка из
   статических входов БЕЗ запуска ребёнка верифицируется, но primary-observation приёмка её ОТКЛОНЯЕТ) —
   закрывает слепое пятно батареи, где `M1` тестировал лишь ОТСУТСТВУЮЩИЙ файл.

**pre-tool.mjs:** `tools/delivery-ack-recovery-barrier.mjs` и `tools/delivery-gate-proof-mutation-battery.mjs`
добавлены в `PROTECTED_PATHS`, `PROTECTED_NAME_PATTERN` и Bash-allowlist (канонические exec-формы).

**Два независимых класса (Sol §3):** (a) изменение child/quality-stage → runtime RED через первичное
наблюдение (нет наблюдаемой nonce-строки реального прогона); (b) изменение самого outer root
(`full-gate`/`quality-gate`/`pre-tool`, установка на не-reviewed коммите) → verify-bundle MANIFEST /
reviewed-HEAD-sha / sha-пин / поведенческий HOOK_INTEGRITY / INSTALL_JOURNAL RED ДО запуска. **Остаточная
граница (Sol §6):** никакой in-repo HMAC/freeze не якорь — кто пишет репозиторий, пишет и секрет/пины;
истинный якорь внешний: reviewed-commit + pinned bundle + человек и enforcement вне рабочей копии.

**Blocker B (V0033):** `record_delivery_ack` (append-only V0033) после authority и ДО deliverability-гейта
воспроизводит committed idempotent replay из immutable `command_receipt` (исходный resultId, ноль новых
side effects); другой hash того же key → 409; отсутствие receipt → актуальная deliverability policy;
lock-order SNAP<IDEM<GOLD сохранён (pre-read без advisory-lock). Оракул `delivery-v0030-upgrade.mjs` PHASE 5
доказывает populated V0031→V0032→V0033.

**Blocker A (reference consumer):** решение об отсутствии pending принимается ВНУТРИ install-транзакции
после meta FOR UPDATE (pending-guard 55000), pending — insert-only (не ON CONFLICT UPDATE), clear —
compare-and-delete по key+snapshot+subscription+body.

**Проверка ЭТОЙ ревизии bundle (до коммита):** синтаксис всех правленых `.mjs` (`node --check`);
поведенческая проверка предложенного `pre-tool.mjs` живыми PreToolUse-payload'ами (deny
Edit/Write/Bash-write обоих новых замороженных файлов, allow их канонических exec-форм, allow
benign-контроль); структурная сверка предложенной пары full-gate/quality-gate (каждый
`requiredSpawnTargets` проходит `spawnsAsSubprocess` по предложенному full-gate; каждое имя из
`MANDATORY_STAGE_NAMES` имеет `appendReceipt("<имя>")`); `verify-bundle.mjs` — манифест
перегенерирован, все хэши сходятся. Полная verify+install-транзакция возможна только на чистом
дереве на проревьюированном коммите (см. Шаг 0) и остаётся за человеком.

### P3-I3-S3a-C4 — внешний trust root для child-proof (разделение entrypoint и observer)

Независимая приёмка cf12842 выявила класс, который C3 не закрыл: `tools/full-gate.mjs` был
ОДНОВРЕМЕННО и вызываемым entrypoint'ом, и «внешним наблюдателем» child-proof стадий. Так как это
один изменяемый файл, мутант мог оставить `runTrackedCapture` в мёртвой ветке (структурные
regex-tripwire проходят), НЕ запуская ребёнка подставить `captured = observeMark + текущий
observeNonce + ожидаемые поля`, зная HMAC-secret/digest/check-IDs собрать точную child-расписку —
`verifyBarrierReceipt`/`verifyDeliveryUpgradeReceipt` вернут `ok:true`, proof-bound stage-расписка
сформируется, acceptance пройдёт при `childActuallySpawned=false`. Captured stdout — не внешнее
наблюдение, пока наблюдатель — тот же изменяемый parent; HMAC — не граница, когда verify и forge в
одном процессе.

**Решение — минимальный внешний trust root, пиннущий фактический runner ДО исполнения.**

**full-gate.mjs (ROOT):** больше не содержит оркестрации. Это крошечный trust-anchor, который делает
ровно четыре вещи: (1) читает ТОЧНЫЕ байты внутреннего runner'а `tools/full-gate-runner.mjs`;
(2) sha256 этих байтов и сверка с `RUNNER_SHA256` — reviewed-пином, вшитым в САМИ reviewed/замороженные
/manifest-хешируемые байты root'а (не sidecar/env/вывод ребёнка); (3) spawn ТОГО ЖЕ файла
(verify-path ≡ exec-path, тот же путь, без окна подмены внутри процесса) ТОЛЬКО при совпадении хеша;
(4) печать единственного канонического токена `ALL QUALITY GATES PASSED` ТОЛЬКО если хеш совпал И этот
spawn вышел 0. Root не проверяет собственную честность и не гоняет ни одной стадии/наблюдения — трюкать
нечего.

**full-gate-runner.mjs (RUNNER, новый замороженный файл):** несёт ВСЮ прежнюю оркестрацию full-gate
(стадии, cross-process lock, runtime-расписки и — критично — OBSERVER child-proof стадий). НЕ является
каноническим entrypoint'ом: его spawn'ит только root, через `child_process` (не Bash — pre-tool его не
видит), и он НЕ добавлен в Bash-allowlist. Runner НИКОГДА не печатает канонический токен и ничего не
самоприёмывает — печатает отдельную non-canonical строку завершения и выходит 0/1.

**Почему это закрывает C4:** ЛЮБОЕ изменение байтов runner'а (включая мутант с мёртвым
`runTrackedCapture` и фабрикацией наблюдения, который всё ещё удовлетворяет каждому структурному
regex) меняет его sha256, поэтому root отказывается его запускать — faking-логика не исполняется
никогда. Runner не может подделать acceptance (не может напечатать токен) и не может заглушить root (не
может переписать пиннутые байты root'а). Наблюдатель больше не делит процесс с вызываемым entrypoint'ом.

**quality-gate.mjs:** четыре гейта, читающие ОРКЕСТРАЦИЮ (`gateMandatoryStagesPresent`,
`gateNumericBoundaryWired`, `gateChildProofObservation`, `checkChildProofStage`), перенацелены на RUNNER;
entrypoint/hook-гейты (stop-gate запускает `tools/full-gate.mjs`, HOOK_INTEGRITY-команды, существование
root'а) остаются на имени ROOT. Новый `gateExternalTrustRoot` (`EXTERNAL_ROOT`) заново вычисляет
фактический sha256 runner'а и требует, чтобы пин root'а ему равнялся, чтобы root читал+хешировал
+fail-closed+спавнил пиннутый runner, чтобы канонический токен печатал ТОЛЬКО root (под условием
exit-статуса) и НЕ печатал runner. Runner добавлен в deny-матрицу `gateHookIntegrity`.

**pre-tool.mjs:** `tools/full-gate-runner.mjs` добавлен в `PROTECTED_PATHS` и `PROTECTED_NAME_PATTERN`
(Edit/Write/Bash-write отклоняются), но НАМЕРЕННО НЕ в Bash-allowlist — он child root'а, не каноника.

**install-bundle.mjs / verify-bundle.mjs:** runner — полноправный участник транзакции: MANIFEST 8→9,
FILES 5→6 (non-gate цель, восстанавливается в phase 1 отката — до journal-aware quality-gate последним),
journal/backup/rollback/post-verify. Пин в root'е и manifest-запись runner'а взаимно согласованы
(оба = sha256 финальных байт runner'а).

**Committed distinguishing probe:** `tools/delivery-gate-proof-mutation-battery.mjs` получил секцию
`C4 EXTERNAL TRUST ROOT`: строит ТОЧНЫЙ inner-parent мутант (мёртвый `runTrackedCapture` + фабрикация
наблюдения текущим nonce + forged receipt) и показывает, что старая in-process модель его бы приняла, а
внешний root отвергает ПО ХЕШУ до исполнения. Секция читает пин как данные (root НЕ исполняется), поэтому
не использует мутируемый root как оракул собственной честности.

**Классы честной границы (Sol §3):** (a) изменён inner runner / quality gate / child → root/runtime
RED (hash-mismatch пина или runtime-наблюдение); (b) root изменён ДО установки → verify-bundle MANIFEST
RED; (c) root изменён ПОСЛЕ установки средствами агента → live pre-tool DENY; (d) пользователь с OS-доступом,
переписывающий одновременно root, hook и installer, — вне in-repo threat model (никакой in-repo артефакт
не якорит против собственного владельца ФС). Истинный якорь внешний: reviewed-commit + atomic installer +
protected installed path + человек.

### P3-I3-S3b — release-mode capacity certification (100k) — release-only mandatory-стадия

**Контекст.** S3b сертифицирует конкретный V1-envelope доставки на 100 000 записей (build → install →
INSTALLED ack ≤ 900 c). Тяжёлую 100k-пробу НЕЛЬЗЯ включать в обычный full-gate (см. LOCK_MAX_AGE_MS):
она mandatory ТОЛЬКО в release-mode. Обычный `node tools/full-gate.mjs` работает без изменений и НЕ
называется release-certified.

**Что уже сделано и проверено (self-contained, low-risk):**
- `tools/delivery-s3b-capacity.mjs` — новая capacity-проба, сделана gate-capable по ТОМУ ЖЕ child-proof
  протоколу, что `tools/delivery-ack-gc-barrier.mjs`: экспортирует `verifyCapacityReceipt({root,
  receiptPath,challenge,secret})`; на genuine full-pass (все mandatory capacity-проверки, включая
  `SNAP hold < 1s`) пишет HMAC-расписку (protocol+challenge+migration-oracle-digest V0024/25/26/30–33+
  точный executed-set) и эхом печатает primary-observation `"[s3b-capacity-observed] <protocol> <nonce>
  <resultsDigest>"` с root-выбранным nonce. Emit подписывает ОТСОРТИРОВАННЫЙ executed-set — ровно как
  barrier-child (Hoare MAJOR: исходная версия подписывала объявленный порядок, и genuine-рецепт никогда
  не верифицировался; негативы-only юнит-тест этого не ловил — вакуумен). Протокол доказан committed-фазой
  `node tools/delivery-s3b-capacity.mjs receipt-selftest` (без стека/staging-env): POSITIVE emit-faithful
  round-trip зелёный + 4 негатива (validly-HMAC'd check-subset / wrong secret / wrong challenge /
  tampered hmac) красные — 5/5 живьём. Импорт `verifyCapacityReceipt` side-effect-free (staging.env/
  versions.json — лениво, не при импорте). Пин пробы sha256 =
  `5d52ec4cbc5e2a39a3c2e881f37b2de4d1c6c811192fce22834f5819aaaf721d`.
- Проба fail-loud RED на нарушении `SNAP hold < 1s` (сейчас ~1.47 c на 100k), поэтому расписка на
  full-run НЕ пишется → **release-gate заблокирован по design** до bounded-GC remediation
  (см. PROJECT_STATUS.md P3-I3-S3b §6). Это корректное fail-closed: зелёный release без capacity-receipt
  невозможен.

**Спецификация регистрации release-стадии (оставшийся шаг — выполнить ЕДИНЫМ юнитом ПОСЛЕ
bounded-GC remediation, когда release-gate станет зелёным; проверять — ТОЛЬКО в disposable-clone):**
1. `tools/proposed/full-gate-runner.mjs`: `import { verifyCapacityReceipt } from "./delivery-s3b-capacity.mjs";`
   объявить `const capacityReceipt = { path, challenge, secret, observeNonce, observeMark:
   "[s3b-capacity-observed]" }`; ввести `const RELEASE = process.env.FULL_GATE_RELEASE === "1";` и
   в `main()` — `if (RELEASE) await runChildProofStage("capacity",
   "tools/delivery-s3b-capacity.mjs", capacityReceipt, verifyCapacityReceipt,
   childProofEnv(capacityReceipt, "S3B_CAPACITY", { S3B_CAPACITY_GATE: "1" }))` (проба в gate-режиме
   гоняет `all` и эмитит observation+receipt). childProofEnv кладёт `S3B_CAPACITY_RECEIPT_{PATH,
   CHALLENGE,SECRET,OBSERVE_NONCE}` — имена, которые проба уже читает.
2. `tools/proposed/full-gate.mjs` (root): перегенерировать `RUNNER_SHA256` = sha256 нового runner;
   в release-mode эмитить ОТДЕЛЬНЫЙ, машинно-различимый токен (напр. `RELEASE CAPACITY CERTIFIED`) в
   ДОПОЛНЕНИЕ к обычному — так standard full-gate PASS не выдаётся за release-certified.
3. `tools/proposed/quality-gate.mjs`: `const CAPACITY_PROBE_SHA256 = "5d52ec4c…"`; `"capacity"` в
   `MANDATORY_STAGE_NAMES` ТОЛЬКО когда release (`FULL_GATE_RELEASE`), иначе standard-gate требовал бы
   несуществующую capacity-расписку → ложный RED; `tools/delivery-s3b-capacity.mjs` в
   `requiredSpawnTargets` (release-ветка); `gateCapacityWired()` через `checkChildProofStage("CAPACITY",
   { probe, pin: CAPACITY_PROBE_SHA256, verifier: "verifyCapacityReceipt", stageName: "capacity",
   receiptVar: "capacityReceipt", envPrefix: "S3B_CAPACITY" })` (вызывать в release-ветке); проверка
   release-токена в `gateExternalTrustRoot`-совместимом виде.
4. `tools/proposed/pre-tool.mjs`: `tools/delivery-s3b-capacity.mjs` в `PROTECTED_PATHS`/
   `PROTECTED_NAME_PATTERN`; каноническую `node tools/delivery-s3b-capacity.mjs`-форму в Bash-allowlist
   (проба сама остаётся editable до заморозки — она frozen-оракул release-стадии).
5. `tools/proposed/verify-bundle.mjs`: перегенерировать MANIFEST (изменятся хэши full-gate,
   full-gate-runner, quality-gate, pre-tool, README, self). `settings.json`/`e2e-phase1.mjs`/
   `install-bundle.mjs` не меняются. install-bundle FILES остаётся 6 — capacity-проба, как и прочие
   frozen-оракулы стадий (`delivery-ack-gc-barrier` и т.п.), это обычный `tools/`-файл, а не gate-файл
   install-транзакции.
6. Верификация в disposable-clone: `verify-bundle <sha>` → `install-bundle <sha>` → standard
   `full-gate` PASS (без capacity); `FULL_GATE_RELEASE=1 full-gate` → гоняет capacity-child (сейчас RED
   на SNAP — ожидаемо; зелёный только после remediation); release-mode без capacity-receipt → RED;
   `delivery-gate-proof-mutation-battery` C4 parent-mutant по-прежнему RED; INSTALL_FAULT install/rollback.

**Почему полная регистрация НЕ выполнена сейчас (расхождение, явно):** слайс RED по retention SNAP-hold —
зелёного release-mode PASS не существует независимо от проводки; а правка frozen trust-root машинерии без
ПОЛНОЙ live-верификации в клоне = установка непроверенного poka-yoke (запрещено). Регистрацию логично
делать вместе с bounded-GC remediation. `full-gate-runner.mjs`/`full-gate.mjs`/`quality-gate.mjs`/
`pre-tool.mjs`/`verify-bundle.mjs`/`install-bundle.mjs` в bundle S3b НЕ трогались (их хэши = pending
S3a-манифест).

### P3-I3-S3c — bounded-GC remediation ВЫПОЛНЕНА; release-регистрация проведена

Remediation по V0034 (split reclaim: `mdm_api.reclaim_one_delivery_snapshot` — tombstone под units-of-ms
SNAP hold; `mdm_api.cleanup_reclaimed_delivery_payload` — advisory-lock-free chunked cleanup) сделала
retention-секцию capacity GREEN (tombstone SNAP hold MAX ≈ 9 ms из 5 замеров @100k против 1.47 c RED). После
этого регистрация из спецификации S3b проведена ЕДИНЫМ юнитом в `tools/proposed/*`:

- **Новый STANDARD child-proof стейдж** `bounded-gc-barrier` (`tools/delivery-bounded-gc-barrier.mjs`,
  G1–G8; G8 — контрпример Codd «конкурентный cleanup + abort → невидимый орфан», закрытый V0035): в
  `full-gate-runner.mjs` (`stageBoundedGcBarrier` через observed `runChildProofStage`), в
  `quality-gate.mjs` (`MANDATORY_STAGE_NAMES` + `CHILD_PROOF_STAGES` + `gateBoundedGcBarrierWired`, пин
  `BOUNDED_GC_BARRIER_PROBE_SHA256`), в `pre-tool.mjs` (PROTECTED + allowlist).
- **Новый STANDARD child-proof стейдж** `delivery-v0034-upgrade` (`tools/delivery-v0034-upgrade.mjs`):
  populated-upgrade оракул V0033→V0034→V0035 (clean-install least privilege, byte-identity, V0035
  orphan-repair, tombstone/cleanup end-to-end) по прецеденту `delivery-v0030-upgrade`; зарегистрирован
  теми же тремя точками (runner `stageDeliveryV34Upgrade`, quality-gate пин
  `DELIVERY_V34_UPGRADE_PROBE_SHA256` + mandatory + child-proof, pre-tool PROTECTED + allowlist).
- **RELEASE-only стейдж** `capacity` (`tools/delivery-s3b-capacity.mjs`): `const RELEASE =
  process.env.FULL_GATE_RELEASE === "1"` в обоих; `if (RELEASE) await stageCapacity()` в runner; `capacity`
  в `MANDATORY_STAGE_NAMES` ТОЛЬКО под RELEASE, `gateCapacityWired()` вызывается только под RELEASE; пин
  `CAPACITY_PROBE_SHA256`. Root `full-gate.mjs` в release-mode печатает ОТДЕЛЬНЫЙ токен `RELEASE CAPACITY
  CERTIFIED` в дополнение к `ALL QUALITY GATES PASSED` (standard PASS не выдаётся за release-certified).
- **Пины пересчитаны согласованно** (после correction-pass C1–C4 + MINOR-2 + раунда P3-I3-S3c-C1 A–E):
  `RUNNER_SHA256` (root) = sha нового runner; `BOUNDED_GC_BARRIER_PROBE_SHA256 = 077e7313…`;
  `DELIVERY_UPGRADE_PROBE_SHA256 = d0e327f9…` (v0030-оракул: флип «obsolete surface closed» после V0036);
  `DELIVERY_V34_UPGRADE_PROBE_SHA256 = afcd5ad1…` (пиновый 14/21 schema-инвариант; digest V0033–V0036;
  populated V0035→V0036 closure-чек с live 42501-пробой); `CAPACITY_PROBE_SHA256 = 32fc16a9…` (раунд C1:
  gate-mode hard-pin 100k + каузальная привязка measured-полей в HMAC + constant-ревалидация verify +
  advisory-lock envelope-замер через COMMIT + status-после-предикатов report). MANIFEST в
  `verify-bundle.mjs` пересчитан (full-gate/full-gate-runner/quality-gate/pre-tool/README/self).
  `settings.json`/`e2e-phase1.mjs`/`install-bundle.mjs` НЕ менялись.
- **Раунд P3-I3-S3c-C1 (A/B):** capacity-стадия в release-режиме force-pin'ит `S3B_ITEMS:"100000"` в
  extra (`childProofEnv` спредит extra последним — ambient не проходит); дитя hard-pin'ит цель и
  fail-loud'ит на конфликтном ambient (defense in depth); расписка несёт measured
  itemCount/partCount/byteCount/streamSha256/lockEnvelopeMaxMs + thresholds под HMAC, verify
  ревалидирует их как константы (underfill/wrong-identity/over-bound RED даже validly-HMAC'd);
  standalone-режим НИКОГДА не эмитит. Report: status выводится ИЗ предикатов до записи,
  kind=historical-report/authoritative:false + commit/dirty/timestamp/challenge/oracleDigest.
- **Anti-false-green сохранён:** standard `full-gate` работает БЕЗ capacity и НЕ печатает release-токен;
  release-mode без валидной capacity-расписки → RED (fail-closed); удалённая/gutted проба → нет
  observe-nonce/receipt → RED; C4 parent-mutant по-прежнему RED по хешу.
- **Live-верификация — в disposable clone** (по прецеденту C1–C4): `verify-bundle <sha>` → `install-bundle
  <sha>` → standard `full-gate` PASS (без capacity, без release-токена) → `FULL_GATE_RELEASE=1 full-gate`
  гоняет capacity-child (теперь GREEN) и печатает release-токен → release-mode без capacity-receipt RED →
  `delivery-gate-proof-mutation-battery` C4 parent-mutant RED → INSTALL_FAULT install/rollback. Bundle НЕ
  устанавливается этим проходом.

### P2-I4 — operations readiness: промоция presentation-проб + V0039 observability oracle + защита операционных скриптов

Единый финальный bundle итерации P2-I4 (frozen owner decisions: presentation-s1
acceptance/upgrade промотируются именно этим bundle; standard gate остаётся быстрым,
тяжёлый clean-host restore и operational drill выделены в ОТДЕЛЬНЫЙ release/DR-гейт).

**full-gate-runner.mjs:**
1. ТРИ новые ОБЯЗАТЕЛЬНЫЕ STANDARD child-proof стадии в точном шаблоне
   `stageDeliveryV34Upgrade()` (runTrackedCapture + primary-observation nonce + независимая
   верификация child-расписки + stage-расписка, привязанная к proof):
   - `presentation-acceptance` → `tools/presentation-s1-acceptance.mjs` (V0037 domainLabel
     инвариант live: конфликт 23514 без side effect, TOCTOU-free под реальной конкуренцией,
     cross-tenant изоляция, search-allowlist, V0038 restored validations,
     verify-invariants на V0001..V0038);
   - `presentation-upgrade` → `tools/presentation-s1-upgrade.mjs` (populated V0037 → V0038
     upgrade oracle — падший full-gate кейс 22023 восстановлен);
   - `ops-v0039-upgrade` → `tools/ops-v0039-upgrade.mjs` (clean V0001..V0039 least-privilege
     поверхность двух read-only observability-функций: EXECUTE только app_worker, STABLE;
     populated V0038 → V0039: rows+schema byte-identical, backlog/delivery агрегаты равны
     ТОЧНО засеянной правде включая deliverability-правило unvalidated-ack, live 42501 для
     app_runtime, anti-vacuous drain-мутация).
   Оба presentation-проба и ops-оракул несут child-proof HMAC-расписку
   (challenge/secret/observe-nonce от рана, digest соответствующих миграций, точный состав
   mandatory-checks) — приняты только через OBSERVED-приёмку.
2. `verifyMandatoryStageReceipts()` передаёт quality-gate receipt path/challenge/secret всех
   трёх новых стадий (PRESENTATION_S1_ACCEPTANCE_RECEIPT_* / PRESENTATION_S1_UPGRADE_RECEIPT_* /
   OPS_V39_UPGRADE_RECEIPT_*).

**quality-gate.mjs:**
3. `MANDATORY_STAGE_NAMES` += `presentation-acceptance`, `presentation-upgrade`,
   `ops-v0039-upgrade` (авторитетная расписочная проверка); `CHILD_PROOF_STAGES` — их
   независимая ре-верификация.
4. Три новых pinned-sha гейта `PRESENTATION_ACCEPTANCE` / `PRESENTATION_UPGRADE` /
   `OPS_V39_UPGRADE` через общий `checkChildProofStage` (пин байтов пробы + импорт verifier +
   точный observed-вызов + observeNonce/observeMark в receipt-конфиге).
5. Поведенческая deny-матрица `gateHookIntegrity` расширена: установленный pre-tool обязан
   ОТКАЗАТЬ Bash-записи каждого из восьми новых замороженных файлов (см. ниже).

**pre-tool.mjs:**
6. В `PROTECTED_PATHS` / `PROTECTED_NAME_PATTERN` добавлены: промотированные оракулы
   `presentation-s1-acceptance.mjs`, `presentation-s1-upgrade.mjs`, `ops-v0039-upgrade.mjs`
   и защищённые операционные скрипты P2-I4 `backup.mjs`, `restore.mjs`,
   `ops-observability-acceptance.mjs`, `dr-restore-acceptance.mjs`, `release-dr-gate.mjs`
   (их integrity — несущая для release/DR-гейта: шифрование бэкапов, fail-closed restore,
   fire→clear alert-приёмка, populated DR-оракул). Их канонические single-line
   `node tools/<name>.mjs`-формы добавлены в Bash exec-allowlist (оператор и drill-агент
   должны уметь их запускать).

**full-gate.mjs (trust root):**
7. `RUNNER_SHA256` перепинован на новый runner.

**Осознанные решения состава (зафиксированы, не упущения):**
- Тяжёлые суиты (`ops-observability-acceptance.mjs` ~45 мин на собственном disposable-стеке;
  `dr-restore-acceptance.mjs` ~15 мин против живого populated staging) в standard full-gate НЕ
  проведены: frozen owner decision разделяет standard gate и release/DR-гейт. Их
  оркестрирует `tools/release-dr-gate.mjs` (замороженный этим bundle) — запускается
  оператором на pilot-хосте по runbooks (weekly-maintenance/RC-процесс); суиты сами
  fail-closed и пишут evidence в `~/.datapulse/release-dr-evidence/`.
- `.github/workflows/quality-gates.yml` по-прежнему не меняется (прецедент Аудита-8 /
  S3a: авторитетное принуждение — mandatory-стадии full-gate, CI-разрыв — принятый residual).

### P2-I5 — закрытие пробела детективного контроля секретов (единственное изменение bundle)

**quality-gate.mjs (`gateSecretsAndPins`):**
1. Прежнее правило требовало, чтобы ключевое слово (`password`/`secret`/`api_key`) стояло
   НЕПОСРЕДСТВЕННО перед `:` или `=`. JSON-форма `"secret": "…"` этому не соответствует, поэтому
   файл, целиком состоящий из сгенерированных учётных данных, проходил гейт. Это не гипотеза:
   отрендеренный Keycloak-realm сертификационного стенда именно так однажды попал в индекс, пока
   `.gitignore` содержал точное имя каталога вместо префикса. Пробел доказан синтетической пробой
   в `tools/nfr-supply-chain.mjs` (проверка `frozen-gate-secret-pattern-coverage`), а не заявлен.
2. Добавлен второй проход, принимающий обе формы ключа — голую и закавыченную — и отбрасывающий
   совпадения, чьё ЗНАЧЕНИЕ является ссылкой, а не литералом: render-плейсхолдер `__NAME__` и
   интерполяция `${…}` / `$(…)` / `$NAME`. Именно эти формы обязан содержать закоммиченный шаблон
   realm, и срабатывание на них научило бы оператора игнорировать гейт.
3. Новый проход ограничен файлами, которые git в принципе способен закоммитить (список
   `git ls-files --others --ignored --exclude-standard` исключается). Рабочее дерево оператора
   штатно содержит отрендеренный realm и локальные env-файлы с настоящими секретами — они
   git-ignored, и гейт про «закоммиченный секрет» не должен на них краснеть. Поведение прежних
   правил (обход всего дерева) намеренно не меняется.
4. Из проверки исключён и сам `tools/proposed/quality-gate.mjs` (как и активный `tools/quality-gate.mjs`):
   файл содержит сами регулярные выражения.

**Осознанные решения состава P2-I5 (зафиксированы, не упущения):**
- Тяжёлые суиты сертификации (`tools/nfr-*.mjs`, `tools/release-nfr-gate.mjs`) в mandatory-стадии
  full-gate НЕ проведены и НЕ заморожены: это прямое следствие frozen owner decision о разделении
  standard gate и release-only гейтов — тот же прецедент, по которому вне full-gate живут
  `ops-observability-acceptance` и `dr-restore-acceptance`. Нагрузочная и soak-фазы измеряются
  десятками минут и требуют собственного disposable-стенда с корпусом.
- `.github/workflows/quality-gates.yml` по-прежнему не меняется (прецедент Аудита-8 / S3a).

### P2-I5-C1 — обязательное доказательство bounded retry / quarantine / redrive

`tools/delivery-v0040-upgrade.mjs` теперь import-safe child-proof oracle: после ровно 39
успешных live checks он печатает primary-observation строку с fresh run nonce/results digest и
пишет HMAC receipt, привязанный к challenge, точному digest `V0040` и полному набору check names.
`verifyDeliveryV0040UpgradeReceipt` не запускает контейнер и re-derives это доказательство в
родителе. Любая неполная/подменённая проба, неверный secret, миграционный tamper или отсутствие
observation оставляет mandatory stage красным.

`full-gate-runner.mjs` проводит `delivery-v0040-upgrade` через observed
`runChildProofStage`; `quality-gate.mjs` требует stage receipt, child-proof pin и реальный spawn,
а `pre-tool.mjs` защищает oracle и разрешает только его канонический single-line node запуск.
Bundle включает byte-identical copies `delivery-v0030-upgrade.mjs` и
`delivery-v0040-upgrade.mjs`, поэтому relative imports runner/gate не зависят от неописанного
активного файла; installer journal-устанавливает их вместе с их pins.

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
