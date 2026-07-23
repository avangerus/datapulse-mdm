# Еженедельное обслуживание (вс 02:00–04:00 Europe/Moscow)

**Предусловия:** maintenance window активно; критических firing-алертов нет
(кроме заранее известных).

## Шаги

1. [routine-health-check.md](routine-health-check.md) полностью.

2. Проверка бэкапов: [backup-verification.md](backup-verification.md)
   (verify последнего + возраст + retention-инвентарь local и off-host).

3. Диск хоста:
   ```
   docker system df
   curl -s "http://127.0.0.1:9090/api/v1/query?query=node_filesystem_avail_bytes{mountpoint=\"/\"}/node_filesystem_size_bytes{mountpoint=\"/\"}"
   ```
   < 30 % свободного — плановая очистка: `docker image prune -f` (только dangling;
   НЕ `-a`, не volumes). < 20 % — [incident-disk-pressure.md](incident-disk-pressure.md).

4. Плановые upgrade (если назначены владельцем) — [upgrade.md](upgrade.md) внутри окна.

5. Раз в месяц: DR-дрилл восстановления в disposable-проект:
   ```
   node tools/dr-restore-acceptance.mjs
   ```
   **Ожидается:** `ALL STEPS PASS` и измеренные RPO/RTO в выводе. Это ЕДИНСТВЕННОЕ
   регулярное доказательство, что бэкапы реально восстановимы.

6. Журнал: дата, версия (`git rev-parse HEAD`), выполненные пункты, отклонения —
   в операционный журнал (append-only файл/тикет владельца).

## Условия прерывания

Любой FAIL в пунктах 2/5 — это инцидент класса critical (бэкапы под угрозой):
эскалация владельцу в тот же день, НЕ дожидаясь окончания окна.
