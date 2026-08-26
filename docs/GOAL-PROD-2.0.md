# /goal-промпт: автономное движение к production-ready 1.0 и заделу 2.0

Самодостаточный текст ниже — копировать в `/goal` целиком. Агент работает
автономно от текущего дерева до максимально готового релиза: production-ready
R1.0 (оба пакета, релизная обвязка) + ядро R2.0 (W5 векторный матчинг),
с ремедиацией подтверждённых багов и фронт-долгом по пути. Все owner-решения
выделены: агент готовит ADR и эскалирует, но никогда не решает их молча.

```text
Coordinate: PROD — autonomous path to production-ready 1.0 + R2.0 core (W5)

Context (стартовые факты, проверяй по дереву):
- Репозиторий: `<repository-root>`, рабочее дерево ГРЯЗНОЕ; ничего чужого не
  коммитить без явного согласования владельца.
- Готово и доказано: W1 (типы v2/теги/canonical number), W2′ (профилирование,
  дельта, манифест, дрейф), W3′ (Mastering Policy + конструктор + экран
  политики), W7 (ссылки с redirect-картой, иерархия с запретом циклов в БД,
  кодовые списки, delivery {id,display}+parent+path). Все — READY FOR REVIEW;
  owner-acceptance не выполнялась.
- Актуальные evidence: w1-dual-read-acceptance 7/7, w2-profiling-acceptance
  12/12, w3-policy-acceptance 7/7, w3-constructor-ui-acceptance 13/13,
  w7-reference-acceptance 9/9, w7-reference-ui-acceptance 2/2,
  ui-layout-audit 15/15, quality-gate 28/28, full-gate
  ALL QUALITY GATES PASSED (827s, run e5c076c9-6717-4178-937b-3e8ba1943330).
- Известные подтверждённые дефекты (docs/REMEDIATION-AUDIT-2026-08-15.md):
  GoldenHandler собирает golden из сырых значений; транспортные сбои в
  push/pull оборачиваются в ConnectorConfigurationException и сжигают
  event-бюджет; три @Scheduled на однопоточном пуле; пустой список webhook'ов
  публикации выглядит успехом; N+1 на горячих путях; фронт без тестов/линтера
  и без parity-гейта api-types↔OpenAPI.
- Owner-решения НЕ приняты: лицензия Community, включение W4′ writeback и его
  референсный путь, подтверждение NFR-целей, T27 (одноглазый маршрут кодовых
  списков), удалённый LLM-ассистент, NAS push/второй remote, публичный CI.

Outcome:
На чистом стенде воспроизводимо проходит production-ready сценарий Community:
первый домен собирается за одну встречу без кода (Reference и Counterparty
пакеты), стюард разбирает только очередь неоднозначностей с объяснениями
«политика N, правило X v1», потребители получают только явно разрешённые поля
через единый контракт, а согласованные исправления возвращаются в источник
одним референсным writeback-путём (если владелец включил его). Релизный
контур честен: лицензия, SBOM, pinned/signed-образы, upgrade rehearsal на
наполненной БД, NFR-цели подтверждены измерениями. Сверх этого заложено ядро
2.0: pgvector-ANN как версионируемый взвешенный признак матчинга с управляемым
пересчётом эмбеддингов, всё локально, без утечки данных за контур.

User journeys:
1. Reference: пустая система → классификатор (шаблон) → записи через заявки
   с согласованием → ссылки/иерархия → публикация → потребитель собирает
   справочник по {id, display} + parent/path.
2. Counterparty: CRM + учётная СУБД + файл → профиль → предложенный маппинг →
   dry-run → политика → загрузка → золотые карточки → дубли через очередь →
   публикация потребителям → (при owner-решении) согласованное исправление
   возвращается в источник с dry-run и ack.
3. AI-ready: опечатка/транслитерация, пропущенная блокирующими ключами,
   попадает в очередь дублей; объяснение включает семантический признак;
   смена модели эмбеддингов — управляемая операция с версией правила.

In scope (фазы, исполнять по порядку; после каждой — гейты и статус):
P0. Подтвердить baseline и ремедиация:
   - перепрогнать acceptance W1/W2′/W3′/W7 и ui-layout-audit; чинить только
     регрессии;
   - GoldenHandler: golden из normalizedPayload, честный verified;
   - классификатор сбоев: причина (IOException/инфраструктура) важнее обёртки;
   - пул планировщика: spring.task.scheduling.pool.size (минимум 3) или
     разнесение tick'ов, метрика наложения;
   - публикация без webhook-конфигурации: явный unconfigured-статус/алерт, не
     DELIVERED; negative-проба на каждый фикс + полный full-gate;
   - N+1: batch-чтения activeMembers/latestSourceVersion/publishedModel на
     горячих путях (golden, connector pull, ingestion chunk).
P1. Рыночные пакеты R1.0:
   - executable acceptance пакетов на чистом staging: Reference и Counterparty
     целиком, по шагам, с отрицательными пробами и замером «первый домен за
     ≤1 рабочий день, 0 строк кода»;
   - приёмка пакетов: ui-layout-audit на всех ролях, публикация потребителям,
     allowlist-границы.
P2. W4′ writeback (guardrail ниже):
   - при owner-решении «включить»: managed consumer writeback (dry-run →
     apply → ack → echo-атрибуция → T30 бессрочный леджер), один референсный
     путь (файл/REST/staging-таблица по решению владельца); только published
     через проекцию; negative: несогласованное не уходит, повтор не дублирует,
     эхо не переворачивает survivorship;
   - без решения: полный ADR (пути, схема леджера, риски) и стоп с эскалацией.
P3. Релизная обвязка 1.0:
   - SBOM и digest-pinning образов (локально); лицензия — ADR с двумя
     вариантами и эскалация;
   - upgrade rehearsal: populated V0001..V0071 → новые миграции, байтовая
     сверка поверхности, rollback-сценарий;
   - повторные NFR-замеры (существующие tools/release-nfr-gate.mjs,
     delivery-s3b-capacity.mjs) и честный отчёт о бюджетах;
   - разрезка PROJECT_STATUS.md на статус-борд и архив доказательств;
   - подпись образов, NAS push, публичный CI — owner-контур: подготовить
     инструкции/ADR, не выполнять без авторизации.
P4. Ядро 2.0 — W5 (АР-6):
   - pgvector-ANN как взвешенный признак матчинга рядом с детерминированными
     (T24: смена образа БД = supply-chain-событие — реализовать и доказать на
     предложенном образе, установку не выполнять без owner-авторизации);
   - модель эмбеддингов версионируется как правило (pin по хешу, T9);
     пересчёт при смене модели — управляемая операция с двумя наборами
     векторов (T26) и троттлингом (T36);
   - локальный semantic recall кандидатов (уже есть NgramTokens — расширить
     до ANN); negative: никаких внешних вызовов/утечки данных;
   - acceptance с регрессионной планкой recall/precision на эталонном корпусе;
   - опциональный LLM-ассистент стюарда: только локальный вариант; удалённый —
     ADR + эскалация.
P5. Фронт и инструменты к 2.0:
   - общий Table-компонент, разрезка OnboardingScreen, parity-гейт
     api-types↔OpenAPI, vitest+eslint в gate, refresh-токен;
   - Testcontainers-слой для read-портов и ключевых mdm_api-функций;
   - дедупликация tools/ в общую библиотеку.

Out of scope:
- W6 (пер-справочные права) и Enterprise-коннекторы (1С/LDAP/шины);
- CDC/собственная шина, ABAC, пер-записьные ACL, ML-решения о слиянии без
  порога и человека;
- удалённый LLM-ассистент, NAS push, подпись образов, публичный CI — без
  owner-авторизации (только ADR/инструкции);
- переписывание готовых W1/W2′/W3′/W7 и frozen V0001–V0071 (новые миграции
  только V0072+; checksums через tools/migration-checksum.mjs).

Product and safety invariants (нарушение = блокер):
1. БД — держатель инвариантов: RLS fail-closed, tenant isolation, идемпотентность,
   SoD, audit/outbox в каждой мутации; новые lock-домены — в глобальный
   порядок ДО реализации (09-TENSION-REGISTER).
2. Исходные факты неизменяемы, merge обратим, каждое значение golden объяснимо
   (источник, правило, уверенность, версия политики).
3. Только опубликованные значения уходят потребителям; writeback — только
   published через delivery-проекцию, с dry-run и ack; внутреннюю БД никто
   не читает.
4. Секреты только secretRef; молчание канала ≠ успех; каждый канал наблюдаем.
5. ИИ не мутирует без человека; предложения — только предложения
   (dry-run/confirm); данные не покидают контур (Community-дефолт локальный).
6. Смена политики/модели не применяется задним числом молча; пересчёт — явная
   управляемая операция.
7. UUID/JSON/коды — не основной язык пользователя.

Exit evidence (наблюдаемо и воспроизводимо):
- P0: каждый фикс с negative-пробой (сырое значение не попадает в golden;
  транспортный сбой не тратит event-бюджет; tick'и не накладываются;
  неконфигурация публикации видна); full-gate зелёный.
- P1: два пакетных сценария на чистом staging целиком (Reference, Counterparty)
  с negative-пробами и метрикой времени; ui-layout-audit зелёный на всех ролях.
- P2: writeback acceptance dry-run→apply→ack→echo + negative (или ADR+эскалация).
- P3: SBOM, pinned images (локально), populated upgrade rehearsal с байтовой
  сверкой, NFR-отчёт, ADR лицензии; status READY FOR REVIEW.
- P4: W5 acceptance с recall/precision-планкой и negative на отсутствие внешних
  вызовов; смена embedding-модели — управляемый пересчёт (T26).
- P5: vitest/eslint зелёные, parity-гейт, Testcontainers-слой, tools-библиотека.
- Каждый этап: backend-тесты + frontend typecheck + quality-gate 28/28 +
  полный full-gate ALL QUALITY GATES PASSED на итоговых байтах.
- Итоговый статус: READY FOR REVIEW / PARTIAL / доказанный PASS; owner-acceptance
  и owner-решения не подменять.

Handoff constraints:
- перед кодом читать CLAUDE.md, AGENTS.md, docs/TARGET-DOD.md,
  docs/VISION.md, docs/ARCHITECTURE-LAYERS.md, docs/R1.0-PLAN.md,
  docs/RELEASE-PLAN.md, docs/ROADMAP-POST-1.0.md,
  docs/REMEDIATION-AUDIT-2026-08-15.md, docs/architecture/*.md (00–09),
  docs/FRONTEND-CLEANUP.md, docs/architecture/adr/README.md;
- каждая новая волна: сначала ADR/дизайн и запись в 09-TENSION-REGISTER,
  потом код, потом acceptance с negative, потом гейты, потом READY FOR REVIEW;
- независимое ревью отдельно от исполнителя; если ревью-агенты недоступны —
  явное перечитывание с письменным отчётом (не объявлять работу принятой);
- рабочий процесс идёт от актуального evidence каждый заход; не переделывать
  завершённые волны; обновлять docs/R1.0-PLAN.md и статусы по ходу.

Среда (факты для исполнителя):
- Windows + Docker; Java: docker run --rm -v "<repository-root>:/workspace"
  -w /workspace gradle:9.2.1-jdk25-alpine gradle --no-daemon
  :backend:control-plane:test :backend:source-data:test
  :backend:application:test --console=plain
- frontend: npm run typecheck --prefix frontend (build через Docker);
- гейты: node tools/quality-gate.mjs и node tools/full-gate.mjs;
- staging: node tools/staging.mjs up|status|health|down|reset (reset только
  --yes); порты из ~/.datapulse/staging.env (сейчас 8080/8081); демо-seed:
  node tools/demo-seed.mjs;
- acceptance: tools/w1-dual-read-acceptance.mjs, w2-profiling-acceptance.mjs,
  w3-policy-acceptance.mjs, w3-constructor-ui-acceptance.mjs,
  w7-reference-acceptance.mjs, w7-reference-ui-acceptance.mjs,
  ui-layout-audit.mjs;
- миграции только V0072+; checksums: node tools/migration-checksum.mjs
  database/migrations/<file>.sql и запись в checksums.json;
- застрявший lock full-gate: os.tmpdir()/datapulse-full-gate.lock, удалять
  только после проверки, что pid мёртв; healthcheck БД уже на TCP
  (pg_isready -h 127.0.0.1) — не откатывать;
- owner-решения: собирать в один список с ADR и эскалировать явно; не
  объявлять owner-acceptance.
```

Точки входа для агента:

- DoD: `docs/TARGET-DOD.md`
- Релизы: `docs/RELEASE-PLAN.md`, `docs/ROADMAP-POST-1.0.md`
- Ремедиация: `docs/REMEDIATION-AUDIT-2026-08-15.md`
- Архитектура/напряжения: `docs/architecture/00-OVERVIEW.md`, `docs/architecture/05-VECTOR-MATCHING.md`, `docs/architecture/09-TENSION-REGISTER.md`
- Фронт: `docs/FRONTEND-CLEANUP.md`
- Контракт делегирования: `CLAUDE.md`, `AGENTS.md`
