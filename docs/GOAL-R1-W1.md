# /goal-промпт: R1.0/W1 для deepseek-v4-flash

Самодостаточный текст ниже — копировать в `/goal` целиком.

```text
Coordinate: R1.0/W1 — канонические типы v2, семантические теги, dual-read (слайсы 2–4)

Outcome:
Опубликованная модель DataPulse описывается ровно пятью структурными классами
text/number/date/flag/link и открытым списком семантических тегов. Теги реально
влияют на движки: дают дефолтные правила качества и матчинга с объяснением
(имя тега + версия правила). Класс number на всём пути хранится каноничной
десятичной строкой, двоичный float запрещён. Опубликованная v1-модель и её
эквивалентная v2-версия дают ИДЕНТИЧНЫЕ golden-решения — это доказано
поведенческим acceptance с negative-пробами.

User journey:
Администратор публикует модель v2 с атрибутами `legalName` (text, тег
legal-name), `taxId` (text, тег inn), `foundedAt` (date), `headcount` (number)
→ система сама добавляет правила качества «ИНН: 10 цифр», «юридическое имя
обязательно» и признак матчинга taxIdExact → загрузка источника → golden-карточки
совпадают с результатами той же модели в v1-синтаксисе (dual-read) → decimal-числа
в payload не превращаются в двоичный float ни на одном шаге.

In scope (слайсы):
1. Закрыть дыру слайса 1: в НОВОЙ v2-модели класс `composite` запрещён
   (он только наследуется из v1 object/collection через адаптер). Проверить
   в EntityModelParser/ModelValidation + тест.
2. Семантические теги в движках:
   - реестр тегов и их дефолтов (минимум: inn → паттерн 10 цифр, email →
     паттерн email, phone → нормализация/паттерн, legal-name/person-name →
     обязательность + similarity-признак);
   - дефолтные quality-правила и matching-признаки применяются при публикации
     модели v2 и EXPLICITLY ссылаются на тег+версию правила;
   - negative: неизвестный тег отклоняется при валидации модели; тег не должен
     менять хранение значения (только поведение движков).
3. Канонический number:
   - нормализация в source-data: числовые значения → каноническая десятичная
     строка (BigDecimal.stripTrailingZeros().toPlainString), никакого
     IEEE float на пути «ingestion → golden → delivery»;
   - negative-пробы: 0.1+0.2-подобные значения, экспоненциальная запись,
     очень большие числа не искажаются; checksum считается по каноничной форме.
4. Поведенческий dual-read acceptance:
   - новые executable acceptance: одна и та же выборка source-строк проходит
     через v1-модель и её v2-эквивалент; golden (значения, версии, решения
     матчинга, quality-issue) обязаны совпасть;
   - negative: малейшее поведенческое расхождение = FAIL (сравнение по
     каноническому JSON, не по количеству строк).

Out of scope:
- конструктор модели в UI (это W3′), векторный матчинг (W5), writeback (W4′),
  пер-справочные права (W6), Enterprise-коннекторы.
- изменение замороженных миграций V0001–V0065 и старого v1-контракта.

Product and safety invariants:
1. БД — держатель инвариантов; мутации через SECURITY DEFINER, RLS fail-closed.
2. Мутации идемпотентны; SoD соблюдён; значимые действия аудируются.
3. Frozen-миграции/контракты не переписываются — только новые V0066+ и новые
   версии контрактов; checksums обновляются через tools/migration-checksum.mjs.
4. UUID/JSON/коды — не основной язык пользователя.
5. Секреты только secretRef; каждый канал наблюдаем; молчание ≠ успех.
6. ИИ не мутирует без человека; Community-дефолт локальный (без внешних вызовов).

Exit evidence (наблюдаемо):
- unit-тесты: теги → дефолты, запрет composite в новом v2, number-нормализация;
- новый acceptance-скрипт (по образцу tools/connector-pg-acceptance.mjs) с
  v1/v2 dual-read: идентичные golden + negative-пробы расхождения;
- negative: неизвестный тег, composite в v2, двоичный float/экспонента/большое
  число, повторная загрузка не плодит версий;
- backend-тесты и frontend typecheck зелёные; quality-gate 28/28; полный
  full-gate зелёный (он включает connector-pg и delivery-push как обязательные
  стадии);
- статусы: READY FOR REVIEW / PARTIAL / доказанный PASS конкретного gate;
  самостоятельно работу не объявлять принятой.

Handoff constraints:
- перед кодом прочитать CLAUDE.md, AGENTS.md, docs/TARGET-DOD.md,
  docs/ARCHITECTURE-LAYERS.md, docs/R1.0-PLAN.md,
  docs/architecture/02-DOMAIN-MODEL-TYPES.md и текущий
  backend/control-plane (EntityModel, EntityModelParser, ModelValidation) —
  слайс 1 уже реализован, НЕ переписывать его заново.
- рабочее дерево грязное: не смешивать с чужими изменениями, frozen-артефакты
  не трогать без авторизации владельца.

Среда (факты для исполнителя):
- Windows + Docker; Java-сборка: docker run --rm -v "<repository-root>:/workspace"
  -w /workspace gradle:9.2.1-jdk25-alpine gradle --no-daemon
  :backend:control-plane:test :backend:application:test --console=plain
- frontend typecheck: npm run typecheck --prefix frontend
- гейты: node tools/quality-gate.mjs и node tools/full-gate.mjs
- acceptance-стек поднимается скриптами самими (см. tools/connector-pg-acceptance.mjs)
- в этом окружении ролевые субагенты gpt-5.6-* недоступны: ревью делать не
  спавном ролей, а явным перечитыванием чужого кода; итоговый статус —
  READY FOR REVIEW.
```
