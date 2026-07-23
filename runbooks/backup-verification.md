# Проверка бэкапов

**Предусловия:** настроены passphrase-файл и `DATAPULSE_BACKUP_TARGET_DIR`.

## Шаги

1. Инвентарь:
   ```
   node tools/backup.mjs list
   ```
   **Ожидается:** списки local и target непусты; верхние имена совпадают; самый свежий —
   не старше 1 часа (RPO). `*.partial` каталогов быть не должно (остаток аварийного
   запуска — удалить старше суток можно `node tools/backup.mjs retention`).

2. Криптографическая проверка САМОГО СВЕЖЕГО бэкапа в OFF-HOST каталоге:
   ```
   node tools/backup.mjs verify <TARGET_DIR>/<имя-бэкапа>
   ```
   **Ожидается:** каждый компонент `OK`, финал `VERIFY PASSED — backup is restorable`.
   Проверяются: манифест, расшифровка+digest обоих дампов и config-бандла, соответствие
   цепочки миграций и realm-шаблона репозиторию, соответствие коммита.

3. Метрика свежести: на дашборде «Backup age (s)» < 3900; алерт `DataPulseBackupStale`
   не firing.

4. Ежемесячно verify недостаточно: реальную восстановимость доказывает только
   restore-дрилл — см. пункт 5 в [weekly-maintenance.md](weekly-maintenance.md).

## Условия прерывания / инцидент

- `VERIFY FAILED` на свежем бэкапе → critical: цепочка бэкапов ненадёжна. Немедленно
  запустить новый `node tools/backup.mjs run`, проверить его; расследовать старый
  (диск? передача на target?). Эскалация владельцу.
- `commit policy` FAIL при совпадающем migration digest — допустимо только осознанно:
  `--allow-commit-mismatch` применяет ЧЕЛОВЕК после чтения объяснения в выводе.

## Evidence

Вывод verify целиком + `node tools/backup.mjs list` в операционный журнал.
