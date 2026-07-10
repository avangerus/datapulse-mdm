# Предлагаемые замены замороженных poka-yoke артефактов

Файлы `tools/quality-gate.mjs`, `tools/full-gate.mjs`, `tools/render-contracts.mjs`,
`.claude/settings.json` и `.claude/hooks/**` заморожены pre-tool-хуком: агент не может
изменить их сам (в том числе через Bash). Замена выполняется только человеком.

## Как применить

Вручную, вне Claude Code (или из терминала, не управляемого хуками):

```
copy tools\proposed\full-gate.mjs tools\full-gate.mjs
copy tools\proposed\pre-tool.mjs  .claude\hooks\pre-tool.mjs
```

Затем `node tools/quality-gate.mjs` — гейт HOOK_INTEGRITY должен остаться зелёным
(маркеры сохранены в обеих версиях).

## Что меняют предложенные версии

### full-gate.mjs
1. **Гонка initdb (стадия 4):** проба готовности через TCP (`pg_isready -h 127.0.0.1`).
   Временный initdb-сервер официального образа postgres слушает только unix-socket,
   поэтому socket-проба под нагрузкой успевает «поймать» временный сервер и падает
   на «database system is shutting down».
2. **Сериализация прогонов:** эксклюзивный lock-каталог в TEMP. Параллельные прогоны
   ломали общий gradle-lock проекта и bind-mounted `frontend/node_modules`.

### pre-tool.mjs
Bash-команды, упоминающие защищённый артефакт, проверяются **allowlist'ом**
(разрешены только `node tools/<gate|render|checksum>.mjs` и явные read-only формы
без редиректов/пайпов), всё остальное отклоняется. Это закрывает продемонстрированные
аудитом обходы denylist'а (python `open().write`, PowerShell `WriteAllText`, perl,
`git apply`).

## Принципиальная граница (не решается внутри репозитория)

Текстовый hook не может остановить команду, которая **не упоминает** защищённый путь
(конкатенация строк, самозаписанный скрипт, запись через вспомогательный процесс).
Для надёжной защиты требуются внешние механизмы:
- managed permissions / sandbox: запрет Bash-записи вне разрешённых каталогов
  на уровне окружения агента, а не репозитория;
- удалённый origin с protected branch: required status checks
  (`.github/workflows/quality-gates.yml` — все 6 джобов) + CODEOWNERS
  (уже настроен на `/tools/quality-gate.mjs`, `/.github/workflows/`, `/deploy/`) —
  тогда «истиной» становится ветка, а не рабочая копия.
