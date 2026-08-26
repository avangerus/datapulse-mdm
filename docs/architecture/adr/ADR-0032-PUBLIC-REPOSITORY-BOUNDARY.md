# ADR-0032: Граница публичного репозитория

- Статус: accepted
- Дата: 2026-08-26
- Область: внешний GitHub repository и публичная документация

## Контекст

DataPulse должен быть доступен внешним пользователям для чтения, запуска и
контрибуций. Рабочая копия при этом содержит внутреннюю инфраструктурную
настройку и непубликуемые прототипы. Кроме того, исторический `PROJECT_STATUS`
содержал внутреннюю remote-ссылку, поэтому очистки текущего файла было бы
недостаточно: reachable Git history также является частью публичного продукта.

## Решение

1. Source, default deployment templates, contracts, migrations, tests, tools и
   архитектурные документы публикуются в новой публичной GitHub repository.
2. `design/` и `site/` остаются локальными unpublished материалами и
   исключаются `.gitignore`; они не являются частью public source tree.
3. Реальные secrets, credentials, внутренние hostnames/addresses и локальные
   machine paths не входят в текущий tree или reachable public history. Для
   deployment публикуются только placeholders и `.env.example`.
4. История публичной ветки была проверена после redaction; исходный NAS remote
   не используется как public remote и удалён из локальной Git-конфигурации.
5. В публичной документации capability считается `implemented/default` только
   если она присутствует в default build, текущих миграциях и опубликованном
   контракте. Feature flags, overlays и design-only решения помечаются
   `conditional` или `proposed/planned`.

Это решение не выбирает лицензию и не превращает публичный repository в
утверждение production readiness; лицензирование остаётся предметом ADR-0031.

## Последствия

Пользователь получает воспроизводимый и понятный публичный контур без доступа к
внутренним адресам и временным материалам. Непубликуемые prototypes можно
развивать отдельно, не смешивая их с API/contract surface. Force-update
публичной ветки был необходим для удаления старой private строки из reachable
history; локальные и серверные приватные копии не являются частью GitHub.

Цена решения — maintainer обязан перед каждым новым релизом проверять не только
рабочее дерево, но и reachable history, а также обновлять статус capability в
HLD/LLD и ADR-регистре при изменении default contour.

## Проверка

- `.gitignore` содержит `design/` и `site/`.
- `git status` не показывает обычных untracked артефактов после cleanup.
- GitHub `master` совпадает с очищенным публичным commit.
- По всем reachable commits выполняется отрицательный scan на внутренний remote,
  локальные пути, реальные private contact strings и high-confidence secrets.
