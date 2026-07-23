# Восстановление clean-host (RTO ≤ 4 часа)

Сценарий: хост утрачен полностью. Есть: off-host каталог бэкапов + passphrase из
кастодии владельца + доступ к git-репозиторию.

**Предусловия:** новый хост с docker и node; go/no-go владельца; сетевой доступ к
off-host каталогу бэкапов и к git.

## Шаги

1. Репозиторий и коммит бэкапа:
   ```
   git clone <репозиторий> datapulse && cd datapulse
   ```
   Открыть `<OFFHOST>/<имя-бэкапа>/manifest.json` (он в открытом виде), взять `commit`:
   ```
   git checkout <commit>
   ```

2. Секреты восстановления:
   - `~/.datapulse/backup-passphrase` ← копия из кастодии владельца (chmod 600);
   - `staging.env` восстанавливать НЕ нужно — он внутри бэкапа; restore извлечёт его
     флагом `--env-out`.

3. Fail-closed проверка:
   ```
   node tools/restore.mjs verify <OFFHOST>/<имя-бэкапа>
   ```
   **Abort:** любой FAIL — другой бэкап; каждый отвергнутый — владельцу.

4. Восстановление с извлечением конфигурации:
   ```
   mkdir -p ~/.datapulse
   node tools/restore.mjs restore <OFFHOST>/<имя-бэкапа> --project datapulse-staging --confirm datapulse-staging --env-out ~/.datapulse/staging.env
   ```
   Первый прогон на чистом хосте собирает образы — это основная часть времени.
   **Ожидается:** `post-restore invariant verification passed`, `RESTORE COMPLETE`.

5. Пере-инициализация операционных секретов, которых нет в бэкапе:
   ```
   node tools/ops.mjs ensure-secrets     # + вписать реальный webhook URL
   node tools/backup.mjs gen-passphrase  # ТОЛЬКО если решено сменить passphrase; иначе скопировать старый
   ```
   Задать `DATAPULSE_BACKUP_TARGET_DIR`; вернуть ежечасный cron бэкапов (см.
   [deploy.md](deploy.md) шаг 6).

6. `node tools/ops.mjs up`; затем полные пост-проверки как в
   [recovery-same-host.md](recovery-same-host.md) шаг 5 (health, реальный вход,
   сверка с владельцем, немедленный новый бэкап).

7. Уведомить потребителей delivery: их реплики валидны (снапшоты восстановлены
   byte-identical), но freshness могла истечь — потребители перезабирают current
   snapshot своим штатным циклом.

8. Зафиксировать фактический RTO (от решения о восстановлении до пост-проверок).

## Rollback / abort

До шага 4 хост пуст — abort свободен. Неудачный шаг 4 повторяется с другим бэкапом;
целевой проект каждый раз пересоздаётся с нуля.

## Evidence

manifest.json использованного бэкапа; вывод verify и restore; RTO; список пост-проверок.
