# Инцидент: нехватка диска (HostDisk*/DataPulseScratchDisk*)

Два разных сигнала:

- **HostDiskLow/Critical** (`node_filesystem_avail_bytes` <20 %/<10 % на `/`) — диск
  ХОСТА, где docker-тома (данные PostgreSQL!). Главный риск: остановка записи БД.
- **DataPulseScratchDisk*** (`datapulse_scratch_disk_free_bytes` в tmpfs приложения) —
  внутренняя scratch-память контейнера приложения; не влияет на данные, но может
  ломать загрузки файлов.

## HostDisk — действия

1. Что занимает:
   ```
   docker system df -v
   ```
2. Безопасная очистка (в порядке предпочтения):
   ```
   docker image prune -f          # только dangling-слои
   docker builder prune -f        # build-кэш
   ```
   НИКОГДА: `docker volume prune`, `docker system prune -a --volumes` — уничтожают данные.
3. Большие локальные артефакты вне docker: старые бэкапы local-каталога
   (`node tools/backup.mjs retention` подчистит сверх политики), логи, evidence-каталоги.
4. Если после очистки <20 % — эскалация владельцу: нужен диск/перенос off-host каталога.

## ScratchDisk — действия

1. Что лежит в /tmp контейнера:
   ```
   docker compose -p datapulse-staging -f deploy/compose.yaml -f deploy/compose.staging.yaml exec application sh -c "ls -la /tmp && df /tmp"
   ```
2. Удалить явные временные файлы (`rm /tmp/<файл>`) ИЛИ перезапустить приложение
   (tmpfs очищается): `... restart application` (сначала evidence).

## Ожидаемое восстановление

Метрики диска пересекают порог вверх → алерты самоочищаются (2-5 мин).

## Evidence

`docker system df -v` до/после; что именно удалено; свободный % до/после.
