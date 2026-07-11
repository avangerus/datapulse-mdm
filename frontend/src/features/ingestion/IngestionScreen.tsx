import { useState } from "react";
import type { Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, IngestionBatch, Problem } from "../../shared/api-types";
import { checksumOf } from "../../shared/checksum";
import { label, translateMessage } from "../../shared/i18n";
import { Badge, Field, Panel, TechnicalDetails, TermHint } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { formatDateTime } from "../../shared/format";

export type IngestionScreenProps = Readonly<{ route: Route }>;

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9-]{1,62}$/u;

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "title" in error) {
    const problem = error as Problem;
    return problem.detail === undefined ? problem.title : `${problem.title}: ${problem.detail}`;
  }
  if (error instanceof Error) return translateMessage(error.message);
  return "Неизвестная ошибка";
}

const BULK_EXAMPLE =
  '[\n  {\n    "sourceSystem": "crm",\n    "sourceEntityType": "supplier",\n    "externalId": "SUP-1001",\n' +
  '    "schemaVersion": 1,\n    "payload": { "legalName": "ООО Альфа Трейд", "taxId": "7707083893" }\n  }\n]';

export function IngestionScreen(_props: IngestionScreenProps) {
  const [knownSources, setKnownSources] = useState<readonly string[]>([]);

  function rememberSource(source: string) {
    setKnownSources((prev) => (prev.includes(source) ? prev : [...prev, source]));
  }

  return (
    <div>
      <Panel title="Источники и загрузки">
        <p className="dp-caption">
          Отдельного управления источниками нет: <TermHint term="Источник" definition="внешняя система, из которой пришли данные." /> —
          это просто система, из которой пришла запись. Здесь вы загружаете данные и находите партии загрузок.
        </p>
        <p className="dp-caption">
          После успешной загрузки данные появятся в «Мастер-записях» не сразу — сначала отрабатывает конвейер
          (сопоставление и расчёт мастер-записи).
        </p>
      </Panel>

      <SingleLoadForm onLoaded={rememberSource} />
      <BulkLoadForm onLoaded={rememberSource} />
      <BatchLookup />

      <Panel title="Источники в этой сессии">
        {knownSources.length === 0 ? (
          <p className="dp-caption">
            Это не реестр источников, а лишь системы-источники, встречавшиеся при загрузках в текущей сессии
            (не полный список). Пока пусто — выполните загрузку выше.
          </p>
        ) : (
          <>
            <p className="dp-caption">
              Не реестр источников: только системы-источники из загрузок этой сессии (не полный список).
            </p>
            <div className="dp-actions">
              {knownSources.map((source) => (
                <Badge key={source} tone="info">
                  {source}
                </Badge>
              ))}
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}

type SubmitState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "busy" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "done"; commandId: string }>;

type AttrRow = Readonly<{ name: string; value: string }>;

function SingleLoadForm(props: Readonly<{ onLoaded: (source: string) => void }>) {
  const [sourceSystem, setSourceSystem] = useState("");
  const [entityType, setEntityType] = useState("");
  const [externalId, setExternalId] = useState("");
  const [schemaVersion, setSchemaVersion] = useState("1");
  const [rows, setRows] = useState<readonly AttrRow[]>([
    { name: "legalName", value: "" },
    { name: "taxId", value: "" },
  ]);
  const [attempted, setAttempted] = useState(false);
  const [state, setState] = useState<SubmitState>({ kind: "idle" });

  function setRow(index: number, patch: Partial<AttrRow>) {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }
  function addRow() {
    setRows((prev) => [...prev, { name: "", value: "" }]);
  }
  function removeRow(index: number) {
    setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev));
  }

  const filled = rows.filter((row) => row.name.trim() !== "");
  const payload: Record<string, unknown> = {};
  for (const row of filled) payload[row.name.trim()] = row.value;
  const duplicateNames = new Set(filled.map((row) => row.name.trim())).size !== filled.length;

  const sourceError = !IDENTIFIER_PATTERN.test(sourceSystem)
    ? "Строчные латинские буквы, цифры и дефис; 2–63 символа (например, crm)."
    : undefined;
  const entityError = entityType.trim() === "" ? "Выберите тип сущности." : undefined;
  const externalError =
    externalId.trim() === "" || externalId.length > 255 ? "Обязательное поле, до 255 символов." : undefined;
  const schemaError = !/^\d+$/u.test(schemaVersion) || Number(schemaVersion) < 1 ? "Целое число ≥ 1." : undefined;
  const payloadError =
    filled.length === 0
      ? "Добавьте хотя бы один атрибут с названием и значением."
      : duplicateNames
        ? "Названия атрибутов не должны повторяться."
        : undefined;

  const valid =
    sourceError === undefined &&
    entityError === undefined &&
    externalError === undefined &&
    schemaError === undefined &&
    payloadError === undefined;

  async function submit() {
    setAttempted(true);
    if (!valid) return;
    setState({ kind: "busy" });
    try {
      const checksum = await checksumOf(payload);
      const result = await invoke<AcceptedCommand>("appendSourceRecord", mutationContext(), {
        body: {
          sourceSystem,
          sourceEntityType: entityType,
          externalId,
          schemaVersion: Number(schemaVersion),
          payload,
          checksum,
        },
      });
      setState({ kind: "done", commandId: result.commandId });
      props.onLoaded(sourceSystem);
    } catch (error) {
      setState({ kind: "error", message: errorMessage(error) });
    }
  }

  return (
    <Panel title="Загрузить запись">
      <p className="dp-caption">Одна <TermHint term="Загрузка" definition="конкретная запись, полученная из источника." /> из источника. JSON знать не нужно — заполните поля.</p>
      <div className="dp-filters">
        <Field label="Система-источник *">
          <input
            value={sourceSystem}
            placeholder="crm"
            aria-invalid={attempted && sourceError !== undefined}
            onChange={(event) => setSourceSystem(event.target.value)}
          />
          {attempted && sourceError !== undefined ? <span className="dp-field-error" role="alert">{sourceError}</span> : null}
        </Field>
        <Field label="Тип сущности *">
          <EntityTypeSelect value={entityType} onChange={setEntityType} />
          {attempted && entityError !== undefined ? <span className="dp-field-error" role="alert">{entityError}</span> : null}
        </Field>
        <Field label="Внешний ID *">
          <input
            value={externalId}
            placeholder="SUP-1001"
            aria-invalid={attempted && externalError !== undefined}
            onChange={(event) => setExternalId(event.target.value)}
          />
          {attempted && externalError !== undefined ? <span className="dp-field-error" role="alert">{externalError}</span> : null}
        </Field>
        <Field label="Версия схемы *">
          <input
            type="number"
            min={1}
            value={schemaVersion}
            aria-invalid={attempted && schemaError !== undefined}
            onChange={(event) => setSchemaVersion(event.target.value)}
          />
          {attempted && schemaError !== undefined ? <span className="dp-field-error" role="alert">{schemaError}</span> : null}
        </Field>
      </div>
      <Field label="Данные записи *">
        <span className="dp-field-hint">
          Заполните по одному атрибуту: название поля и значение. Набор допустимых полей зависит от модели типа
          сущности (пример для «поставщика»: legalName, taxId).
        </span>
        {rows.map((row, index) => (
          <div key={index} style={{ display: "flex", gap: 8, marginTop: 6, maxWidth: "100%" }}>
            <input
              style={{ flex: "1 1 40%", minWidth: 0 }}
              aria-label={`Название атрибута ${index + 1}`}
              placeholder="legalName"
              value={row.name}
              onChange={(event) => setRow(index, { name: event.target.value })}
            />
            <input
              style={{ flex: "1 1 60%", minWidth: 0 }}
              aria-label={`Значение атрибута ${index + 1}`}
              placeholder="ООО Альфа Трейд"
              value={row.value}
              onChange={(event) => setRow(index, { value: event.target.value })}
            />
            <button
              type="button"
              className="dp-button secondary"
              aria-label={`Удалить атрибут ${index + 1}`}
              disabled={rows.length <= 1}
              onClick={() => removeRow(index)}
            >
              ×
            </button>
          </div>
        ))}
        <div className="dp-actions">
          <button type="button" className="dp-button secondary" onClick={addRow}>
            + Атрибут
          </button>
        </div>
        {attempted && payloadError !== undefined ? <span className="dp-field-error" role="alert">{payloadError}</span> : null}
      </Field>
      <details>
        <summary>Технический JSON (для интегратора)</summary>
        <pre style={{ overflowX: "auto", background: "var(--dp-surface, #f6f7f9)", padding: 8, borderRadius: 6 }}>
          {JSON.stringify(payload, null, 2)}
        </pre>
        <span className="dp-field-hint">Так данные уходят в API. Контрольная сумма считается автоматически.</span>
      </details>
      <div className="dp-actions">
        <button className="dp-button" type="button" disabled={state.kind === "busy"} onClick={() => void submit()}>
          Загрузить
        </button>
      </div>
      <SubmitResult state={state} />
    </Panel>
  );
}

function BulkLoadForm(props: Readonly<{ onLoaded: (source: string) => void }>) {
  const [text, setText] = useState(BULK_EXAMPLE);
  const [attempted, setAttempted] = useState(false);
  const [state, setState] = useState<SubmitState>({ kind: "idle" });

  async function submit() {
    setAttempted(true);
    setState({ kind: "busy" });
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 500) {
        throw new Error("Ожидается непустой JSON-массив (до 500 записей).");
      }
      const records = await Promise.all(
        parsed.map(async (raw, index) => {
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error(`Запись №${index + 1}: должна быть объектом.`);
          }
          const item = raw as Record<string, unknown>;
          const sourceSystem = item["sourceSystem"];
          const sourceEntityType = item["sourceEntityType"];
          const externalId = item["externalId"];
          const payload = item["payload"];
          if (typeof sourceSystem !== "string" || typeof sourceEntityType !== "string" || typeof externalId !== "string") {
            throw new Error(`Запись №${index + 1}: нужны строковые sourceSystem, sourceEntityType, externalId.`);
          }
          if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
            throw new Error(`Запись №${index + 1}: payload должен быть объектом.`);
          }
          const schemaVersionRaw = item["schemaVersion"];
          const schemaVersion = typeof schemaVersionRaw === "number" ? schemaVersionRaw : 1;
          return {
            sourceSystem,
            sourceEntityType,
            externalId,
            schemaVersion,
            payload,
            checksum: await checksumOf(payload),
          };
        }),
      );
      const result = await invoke<AcceptedCommand>("appendSourceRecordsBulk", mutationContext(), {
        body: { records },
      });
      setState({ kind: "done", commandId: result.commandId });
      for (const record of records) props.onLoaded(record.sourceSystem);
    } catch (error) {
      setState({ kind: "error", message: errorMessage(error) });
    }
  }

  return (
    <Panel title="Массовая загрузка (режим интегратора)">
      <p className="dp-caption">
        Для интеграторов: JSON-массив записей (до 500). Это не основной способ onboarding — для одной записи
        используйте форму выше. Контрольная сумма считается для каждой записи автоматически.
      </p>
      <Field label="Записи (JSON-массив) *">
        <textarea
          value={text}
          rows={8}
          aria-invalid={attempted && state.kind === "error"}
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      <div className="dp-actions">
        <button className="dp-button" type="button" disabled={state.kind === "busy"} onClick={() => void submit()}>
          Загрузить массово
        </button>
      </div>
      <SubmitResult state={state} />
    </Panel>
  );
}

type BatchState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "busy" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "done"; batch: IngestionBatch }>;

function BatchLookup() {
  const [batchId, setBatchId] = useState("");
  const [state, setState] = useState<BatchState>({ kind: "idle" });

  async function lookup() {
    if (batchId.trim() === "") return;
    setState({ kind: "busy" });
    try {
      const batch = await invoke<IngestionBatch>("getIngestionBatch", readContext(), {
        params: { batchId: batchId.trim() },
      });
      setState({ kind: "done", batch });
    } catch (error) {
      setState({ kind: "error", message: errorMessage(error) });
    }
  }

  return (
    <Panel title="Найти партию по ID">
      <p className="dp-caption">
        Идентификатор партии возвращается при её регистрации. Списка всех партий нет — партия ищется по ID.
      </p>
      <div className="dp-filters">
        <Field label="ID партии">
          <input
            value={batchId}
            placeholder="00000000-0000-0000-0000-000000000000"
            onChange={(event) => setBatchId(event.target.value)}
          />
        </Field>
        <button className="dp-button" type="button" disabled={state.kind === "busy" || batchId.trim() === ""} onClick={() => void lookup()}>
          Найти
        </button>
      </div>
      {state.kind === "error" ? <div className="dp-error">{state.message}</div> : null}
      {state.kind === "done" ? (
        <>
          <dl className="dp-kv">
            <dt>Источник</dt>
            <dd>{state.batch.sourceSystem}</dd>
            <dt>Статус</dt>
            <dd>
              <Badge tone="info">{label("batchStatus", state.batch.status)}</Badge>
            </dd>
            <dt>Отправлено</dt>
            <dd>{state.batch.submittedCount}</dd>
            <dt>Принято</dt>
            <dd>{state.batch.acceptedCount}</dd>
            <dt>Отклонено</dt>
            <dd>{state.batch.rejectedCount}</dd>
            <dt>Создана</dt>
            <dd>{formatDateTime(state.batch.createdAt)}</dd>
            <dt>Закрыта</dt>
            <dd>{formatDateTime(state.batch.closedAt)}</dd>
          </dl>
          <TechnicalDetails entries={[{ label: "batchId", value: state.batch.batchId }]} />
        </>
      ) : null}
    </Panel>
  );
}

function SubmitResult(props: Readonly<{ state: SubmitState }>) {
  const { state } = props;
  if (state.kind === "idle") return null;
  if (state.kind === "busy") return <div className="dp-meta">Загрузка…</div>;
  if (state.kind === "error") return <div className="dp-error">{state.message}</div>;
  return (
    <div>
      <div className="dp-meta">
        Загрузка принята. Данные появятся в <a href="#/entities">Мастер-записях</a> после обработки конвейером.
      </div>
      <TechnicalDetails entries={[{ label: "commandId", value: state.commandId }]} />
    </div>
  );
}
