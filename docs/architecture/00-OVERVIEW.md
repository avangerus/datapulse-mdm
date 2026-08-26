# Архитектура целевой системы — обзор

Пакет: `00` обзор · `01` Mastering Policy · `02` модель и типы · `03` коннекторы ·
`04` структуры · `05` векторный матчинг · `06` writeback · `07` open-core ·
`08` NFR · `09` реестр точек напряжения.

Назначение пакета: снять с исполнителя все **необратимые и опасные** решения,
оставив ему свободу в реализации. Что здесь не зафиксировано — исполнитель
решает сам по фактам репозитория. Цель — `docs/TARGET-DOD.md`, рамка —
`docs/VISION.md`.

## 1. Контекст

```mermaid
flowchart LR
  subgraph SRC["Источники заказчика"]
    ERP[ERP / CRM / billing]
    DB[(PostgreSQL / MS SQL)]
    FS[Файлы: CSV/XLSX<br/>SFTP/SMB/S3]
    API[REST API]
  end
  subgraph DP["DataPulse (single node)"]
    CONN[Коннекторы + профилирование]
    CORE[Ядро: ingestion → matching →<br/>golden → stewardship → publication]
    POL[Mastering Policy]
    DEL[Доставка: снапшоты/события/<br/>реплики/writeback]
  end
  subgraph CONS["Потребители"]
    CDB[(Реплика в БД потребителя)]
    CAPI[REST pull + события]
    WB[Writeback в источники]
  end
  STW[Data steward:<br/>очередь неоднозначностей]
  ADM[Администратор данных:<br/>конструктор домена, политика]

  SRC --> CONN --> CORE --> DEL
  POL -.управляет.-> CONN & CORE & DEL
  DEL --> CDB & CAPI
  DEL --> WB --> SRC
  STW --- CORE
  ADM --- POL
```

Принципы, унаследованные от Core и не подлежащие пересмотру:

1. **БД — держатель инвариантов доступа и целостности.** Идемпотентность,
   tenant isolation, SoD, append-only, аудит живут в SECURITY DEFINER-функциях
   PostgreSQL. Вычислительные способности (нормализация, канонический checksum,
   профилирование, инференс) — авторитет приложения, как уже принято в Core
   (V0023: checksum single authority). Новые подсистемы следуют этому же
   разделению.
2. **Один сертифицированный входной путь** (АР-1): любые коннекторы приземляют
   данные через существующий ingestion-контракт.
3. **Один выходной контракт** (АР-3): любые формы поставки (включая writeback) —
   managed consumer поверх подписка → проекция → снапшот → ack.
4. **Объяснимость**: каждое автоматическое решение ссылается на версию правила
   и (новое) версию Mastering Policy.

## 2. Модули: существующие и новые

```mermaid
flowchart TD
  kernel --> controlplane[control-plane<br/>+ policy-агрегат]
  controlplane --> sourcedata[source-data<br/>+ профилирование]
  sourcedata --> identity[identity<br/>+ векторные признаки]
  identity --> masterdata[master-data<br/>+ структуры: ссылки/иерархии]
  masterdata --> governance
  controlplane --> delivery[delivery<br/>+ writeback-порты]
  masterdata --> delivery
  subgraph caps["capability-модули"]
    persistence[(persistence<br/>database)]
    integrations[integrations<br/>network: коннекторы,<br/>embedding-провайдер]
  end
  governance --> persistence
  delivery --> persistence
  delivery --> integrations
  sourcedata -.порты.-> integrations
  persistence --> application[application<br/>composition root:<br/>workers, REST, UI-api]
  integrations --> application
```

Решение: **новых Gradle-модулей не создаём без нужды** — новые способности
входят в существующие модули по их назначению (профилирование — source-data,
структуры — master-data, транспорты — integrations, новые SQL-области —
persistence + миграции V0045+). `architecture/modules.json` расширяется только
если исполнитель докажет, что granularity мешает. Точка напряжения T18
(планировщик коннекторов в том же процессе) — см. `09`.

## 3. Сквозной поток с новыми стадиями

```mermaid
sequenceDiagram
  participant S as Источник
  participant C as Коннектор
  participant P as Профилировщик
  participant I as Ingestion (существующий)
  participant M as Matching (+вектор)
  participant G as Golden
  participant Q as Очередь стюарда
  participant D as Доставка
  S->>C: полный срез / push / файл
  C->>P: образец → профиль (пустоты, форматы,<br/>распределения, уникальность)
  P-->>C: профиль + предложенный маппинг
  C->>I: атомарная партия (тот же контракт)
  I->>I: дельта по содержимому (строится в W2′, T21):<br/>неизменённое — отбрасывается
  I->>M: outbox: новые версии
  M->>M: кандидаты (ключи + ANN) → скоринг → порог политики
  M->>G: уверенные — авто
  M->>Q: неоднозначные — человеку с объяснением
  G->>D: публикация по политике
  D->>S: writeback согласованных исправлений (ack)
```

## 4. Данные: карта схем БД

| Схема | Сейчас | Добавляется |
|---|---|---|
| `mdm_control` | модели, источники, маппинги | агрегат политики, профили источников, паспорта коннекторов, расписания |
| `mdm_data` | source/golden версии, кластеры, match cases, качество | ссылки/redirect-карта сущностей, иерархия (замыкание/путь), embeddings (pgvector) |
| `mdm_audit` | аудит, publication ledger | привязка решений к версии политики |
| `mdm_delivery` | outbox, снапшоты, ack, receipts | writeback-леджер (ожидаемые эхо-значения, ack источника) |
| `mdm_security` | роли, RLS-функции | хранилище секретов коннекторов (шифрование на уровне приложения) |

Все новые таблицы наследуют обязательный шаблон: `tenant_id` + forced RLS +
append-only там, где история, + идемпотентные функции в `mdm_api`.

## 5. Состав рыночного 1.0 (сборка волн)

`Core (построен)` + `W1 типы v2` + `W2′ коннекторы+профилирование` +
`W3′ конструктор+политика` + `W7 структуры` + `W4′ поставка+writeback`.
W5 (вектор) — параллельный усилитель. W6 — Enterprise. Порядок и зависимости —
`ROADMAP-POST-1.0.md` §0; критерии готовности — `TARGET-DOD.md`.
