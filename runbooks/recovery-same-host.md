# Восстановление same-host (RTO ≤ 1 час)

Сценарий: хост и репозиторий целы, но данные повреждены/утеряны (сбой томов,
разрушительная ошибка). Восстанавливаем последний проверенный бэкап В ТОТ ЖЕ проект.

**Предусловия (все обязательны):**
- явное go/no-go владельца (production restore — только человек);
- `~/.datapulse/backup-passphrase` на месте;
- выбран бэкап: обычно верхний из `node tools/backup.mjs list` (local, при недоступности —
  target); записать его имя;
- репозиторий на коммите бэкапа: `git rev-parse HEAD` == `commit` из
  `<бэкап>/manifest.json` (иначе `git checkout <commit>` или осознанный
  `--allow-commit-mismatch` при совпадающем migration digest);
- пользователи предупреждены: стек будет остановлен и пересоздан.

## Шаги

1. Снять evidence текущего (сломанного) состояния — README §7. НЕ пропускать:
   после restore причина потери данных исчезнет вместе с томами.

2. Fail-closed проверка бэкапа (цели ещё НЕ касается):
   ```
   node tools/restore.mjs verify ~/.datapulse/backups/<имя-бэкапа>
   ```
   **Abort:** любой `FAIL` → взять предыдущий бэкап из list, повторить verify;
   докладывать владельцу о каждом отвергнутом.

3. Восстановление (ДЕСТРУКТИВНО для датасета проекта — тома пересоздаются):
   ```
   node tools/restore.mjs restore ~/.datapulse/backups/<имя-бэкапа> --project datapulse-staging --confirm datapulse-staging
   ```
   Порядок внутри: пустые тома → frozen-миграции (схема/роли) → data-only load →
   Keycloak realm re-import из шаблона → полный стек → живые инварианты.
   **Ожидается:** `post-restore invariant verification passed` и
   `RESTORE COMPLETE ... total (...)` с тайм-брейкдауном.

4. Ops-оверлей: `node tools/ops.mjs up`.

5. Пост-проверки:
   - [routine-health-check.md](routine-health-check.md) полностью;
   - реальный вход пользователя в UI (http://127.0.0.1:8080) с существующей учёткой;
   - выборочная сверка данных с владельцем (последние известные записи);
   - немедленно новый бэкап: `node tools/backup.mjs run`.

6. Зафиксировать фактический RTO (строка `RESTORE COMPLETE ... total`) в журнал.

## Rollback / abort

До шага 3 система не изменялась — abort безопасен всегда. После начала шага 3 путь
только вперёд: at worst повторить шаг 3 с другим (более старым) бэкапом. Restore
идемпотентен: каждый запуск начинается с полного пересоздания томов.

## Evidence

Evidence шага 1; вывод verify; вывод restore целиком; результат пост-проверок; RTO.
