import { useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { mutationContextWithKey, readContext } from "../../platform/session";
import type {
  AcceptedCommand,
  ConnectionType,
  IngestionBatch,
  MappingRow,
  ModelDefinition,
  SourceObjectPage,
  SourceSystemPage,
} from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { attributeLabel, entityTypeLabel } from "../../shared/i18n";
import { Badge, EmptyState, Field, Panel, QueryView } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { checksumOf } from "../../shared/checksum";
import { describeColumns, parseCsv, type ParsedCsv, type SourceColumnDraft } from "./csv";
import { TRANSFORMS, DATE_FORMATS, applyTransform, type TransformId } from "./transforms";
import {
  EXTERNAL_ID_LABEL,
  EXTERNAL_ID_TARGET,
  buildRecord,
  modelAttributes,
  targetLabel,
  validateMapping,
  type ModelAttribute,
} from "./mapping";

export type OnboardingScreenProps = Readonly<{ route: Route }>;

const CONNECTION_LABELS: Record<ConnectionType, string> = {
  "csv-file": "CSV / файл",
  "rest-api": "REST API",
};

type Step = 1 | 2 | 3 | 4 | 5;

// One stable idempotency key per logical operation, generated once per wizard run. A user/network retry
// of the same step reuses its key, so the server dedupes instead of creating a second source/object/
// mapping/batch.
type OpKeys = Readonly<{
  source: string;
  object: string;
  mapping: string;
  activate: string;
  batch: string;
  bulk: string;
  close: string;
}>;

function freshKeys(): OpKeys {
  return {
    source: crypto.randomUUID(),
    object: crypto.randomUUID(),
    mapping: crypto.randomUUID(),
    activate: crypto.randomUUID(),
    batch: crypto.randomUUID(),
    bulk: crypto.randomUUID(),
    close: crypto.randomUUID(),
  };
}

// Persist the operation keys for the current wizard run in sessionStorage, so a page reload or a
// navigation away-and-back keeps the SAME keys — a retry then dedupes on the server instead of creating
// a second source/object/mapping/batch. Cleared when the run finishes or is abandoned.
const KEYS_STORAGE = "datapulse.onboarding.keys";
function loadOrCreateKeys(): OpKeys {
  try {
    const raw = window.sessionStorage.getItem(KEYS_STORAGE);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Partial<OpKeys>;
      const ids = ["source", "object", "mapping", "activate", "batch", "bulk", "close"] as const;
      if (ids.every((id) => typeof parsed[id] === "string")) return parsed as OpKeys;
    }
  } catch {
    /* fall through to a fresh set */
  }
  const keys = freshKeys();
  window.sessionStorage.setItem(KEYS_STORAGE, JSON.stringify(keys));
  return keys;
}
function clearKeys(): void {
  window.sessionStorage.removeItem(KEYS_STORAGE);
}

type WizardState = {
  keys: OpKeys;
  reason: string;
  name: string;
  description: string;
  connectionType: ConnectionType;
  parsed?: ParsedCsv;
  columnDrafts: SourceColumnDraft[];
  objectName: string;
  sourceCode: string;
  sourceSystemId: string;
  sourceObjectId: string;
  targetType: string;
  attributes: readonly ModelAttribute[];
  rows: MappingRow[];
  mappingVersionId: string;
  batchId: string;
  submittedCount: number;
  rejectedCount: number;
};

const EMPTY: WizardState = {
  keys: freshKeys(),
  reason: "",
  name: "",
  description: "",
  connectionType: "csv-file",
  columnDrafts: [],
  objectName: "",
  sourceCode: "",
  sourceSystemId: "",
  sourceObjectId: "",
  targetType: "",
  attributes: [],
  rows: [],
  mappingVersionId: "",
  batchId: "",
  submittedCount: 0,
  rejectedCount: 0,
};

type View = Readonly<{ kind: "list" } | { kind: "wizard" } | { kind: "detail"; id: string; name: string }>;

export function OnboardingScreen(_props: OnboardingScreenProps) {
  const [view, setView] = useState<View>({ kind: "list" });

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Настройка данных</div>
          <h1>Источники</h1>
          <p>
            Подключение источников, сопоставление их полей с типами мастер-данных и загрузка данных в систему.
            Это административный раздел — обычному специалисту по данным он не нужен.
          </p>
        </div>
        {view.kind === "list" ? (
          <button className="dp-button" type="button" onClick={() => setView({ kind: "wizard" })}>
            Создать источник
          </button>
        ) : null}
      </div>
      {view.kind === "list" ? <SourcesList onOpen={(id, name) => setView({ kind: "detail", id, name })} /> : null}
      {view.kind === "wizard" ? <Wizard onExit={() => setView({ kind: "list" })} /> : null}
      {view.kind === "detail" ? <SourceDetail id={view.id} name={view.name} onBack={() => setView({ kind: "list" })} /> : null}
    </div>
  );
}

function SourcesList(props: Readonly<{ onOpen: (id: string, name: string) => void }>) {
  const query = useApiQuery(() => invoke<SourceSystemPage>("listSourceSystems", readContext(), {}), []);
  return (
    <Panel>
      <QueryView state={query.state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="Источников пока нет"
              message="Создайте источник, чтобы подключить файл и настроить сопоставление полей."
            />
          ) : (
            <div className="dp-table-scroll">
              <table className="dp-table">
                <thead>
                  <tr>
                    <th>Название</th>
                    <th>Тип подключения</th>
                    <th>Состояние</th>
                    <th>Создан</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((item) => (
                    <tr key={item.id} className="clickable" onClick={() => props.onOpen(item.id, item.name)}>
                      <td>
                        <b>{item.name}</b>
                        <small className="dp-source-chip" style={{ display: "block" }}>код {item.code}</small>
                      </td>
                      <td>{CONNECTION_LABELS[item.connectionType] ?? item.connectionType}</td>
                      <td>
                        <Badge tone={item.status === "active" ? "ok" : "warn"}>
                          {item.status === "active" ? "Активен" : "Отключён"}
                        </Badge>
                      </td>
                      <td>{new Date(item.createdAt).toLocaleString("ru-RU")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </QueryView>
    </Panel>
  );
}

function SourceDetail(props: Readonly<{ id: string; name: string; onBack: () => void }>) {
  const objects = useApiQuery(
    () => invoke<SourceObjectPage>("listSourceObjects", readContext(), { params: { sourceSystemId: props.id } }),
    [props.id],
  );
  return (
    <div>
      <div className="dp-actions" style={{ marginTop: 0, marginBottom: 12 }}>
        <button className="dp-button secondary" type="button" onClick={props.onBack}>← К источникам</button>
      </div>
      <Panel title={`Источник: ${props.name}`}>
        <p className="dp-caption">Объекты источника (например, файлы или ресурсы) и обнаруженные в них колонки.</p>
        <QueryView state={objects.state}>
          {(page) =>
            page.items.length === 0 ? (
              <EmptyState title="Объектов пока нет" message="Добавьте объект источника через мастер создания." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead><tr><th>Объект</th><th>Колонки</th><th>Создан</th></tr></thead>
                  <tbody>
                    {page.items.map((object) => (
                      <tr key={object.id}>
                        <td>{object.name}</td>
                        <td>{object.columns.map((column) => column.name).join(", ")}</td>
                        <td>{new Date(object.createdAt).toLocaleString("ru-RU")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </QueryView>
      </Panel>
    </div>
  );
}

function Wizard(props: Readonly<{ onExit: () => void }>) {
  const [state, setState] = useState<WizardState>(() => ({ ...EMPTY, keys: loadOrCreateKeys() }));
  function exit() {
    clearKeys();
    props.onExit();
  }
  const [step, setStep] = useState<Step>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const patch = (values: Partial<WizardState>) => setState((prev) => ({ ...prev, ...values }));

  function fail(message: string) {
    setError(message);
    setBusy(false);
  }

  // Step 1 -> create the source system (real API), then move to file selection.
  async function submitSource() {
    setError("");
    if (state.name.trim() === "") return fail("Укажите название источника");
    if (state.reason.trim().length < 3) return fail("Укажите причину настройки (не менее 3 символов)");
    setBusy(true);
    try {
      const created = await invoke<AcceptedCommand>("createSourceSystem", mutationContextWithKey(state.keys.source), {
        body: { name: state.name, description: state.description, connectionType: state.connectionType, reason: state.reason },
      });
      const list = await invoke<SourceSystemPage>("listSourceSystems", readContext(), {});
      const mine = list.items.find((item) => item.id === created.commandId);
      patch({ sourceSystemId: created.commandId, sourceCode: mine?.code ?? "" });
      setBusy(false);
      setStep(2);
    } catch (exception) {
      fail(messageOf(exception));
    }
  }

  async function onFile(file: File) {
    setError("");
    const text = await file.text();
    const parsed = parseCsv(text);
    patch({ parsed, columnDrafts: [...describeColumns(parsed)], objectName: state.objectName || file.name.replace(/\.[^.]+$/u, "") });
  }

  function reparse(override: Partial<{ delimiter: string; hasHeader: boolean }>) {
    if (state.parsed === undefined) return;
    const text = rebuildText(state.parsed);
    const parsed = parseCsv(text, { ...state.parsed.dialect, ...override });
    patch({ parsed, columnDrafts: [...describeColumns(parsed)] });
  }

  // Step 2/3 -> persist the source object with its detected columns, then load the target model attributes.
  async function submitObject() {
    setError("");
    if (state.parsed === undefined) return fail("Выберите CSV-файл");
    if (state.objectName.trim() === "") return fail("Укажите название объекта источника");
    setBusy(true);
    try {
      const created = await invoke<AcceptedCommand>("createSourceObject", mutationContextWithKey(state.keys.object), {
        params: { sourceSystemId: state.sourceSystemId },
        body: {
          // Only structural metadata (name/type) is sent — sample CSV cell values stay in the browser and
          // are never stored in the Control Plane.
          name: state.objectName,
          columns: state.columnDrafts.map((column) => ({ name: column.name, type: column.type })),
          reason: state.reason,
        },
      });
      patch({ sourceObjectId: created.commandId });
      setBusy(false);
      setStep(3);
    } catch (exception) {
      fail(messageOf(exception));
    }
  }

  async function chooseTarget(modelId: string) {
    patch({ targetType: modelId });
    if (modelId === "") return;
    try {
      const model = await invoke<ModelDefinition>("getModel", readContext(), { params: { modelId } });
      const attributes = modelAttributes(model.definition);
      const rows: MappingRow[] = state.columnDrafts.map((column) => {
        const match = attributes.find((attribute) => attribute.name.toLowerCase() === column.name.toLowerCase());
        return { sourceColumn: column.name, targetAttribute: match?.name ?? "", transform: "none", ignore: false };
      });
      patch({ attributes, rows });
    } catch (exception) {
      fail(messageOf(exception));
    }
  }

  function setRow(index: number, values: Partial<MappingRow>) {
    setState((prev) => ({ ...prev, rows: prev.rows.map((row, i) => (i === index ? { ...row, ...values } : row)) }));
  }

  // Step 4 -> save + activate the mapping (real, versioned), then to the load step.
  async function activate() {
    setError("");
    setBusy(true);
    try {
      const saved = await invoke<AcceptedCommand>("saveMapping", mutationContextWithKey(state.keys.mapping), {
        body: { sourceObjectId: state.sourceObjectId, targetEntityType: state.targetType, mappings: state.rows, reason: state.reason },
      });
      await invoke<AcceptedCommand>("activateMapping", mutationContextWithKey(state.keys.activate), {
        params: { mappingVersionId: saved.commandId },
        body: { reason: state.reason },
      });
      patch({ mappingVersionId: saved.commandId });
      setBusy(false);
      setStep(5);
    } catch (exception) {
      fail(messageOf(exception));
    }
  }

  // Step 5 -> real load: register a batch, transform each row through the active mapping, post via the
  // existing bulk ingestion API (idempotent) into the real matching/golden pipeline.
  async function runLoad() {
    setError("");
    if (state.parsed === undefined) return;
    setBusy(true);
    const built = state.parsed.rows
      .map((row) => rowValues(state.parsed!.columns, row))
      .map((values) => buildRecord(values, state.rows, state.attributes));
    const ready = built.filter((record) => record.status !== "rejected");
    const dropped = built.filter((record) => record.status === "rejected");
    const submittedTotal = built.length;
    let createdBatchId = "";
    try {
      const records = await Promise.all(
        ready.map(async (record) => ({
          sourceSystem: state.sourceCode,
          sourceEntityType: state.targetType,
          externalId: record.externalId,
          schemaVersion: 1,
          payload: record.payload,
          checksum: await checksumOf(record.payload),
        })),
      );
      // Client-rejected rows are sent as EXPLICIT rejections so the server records and counts them — the
      // batch's rejected total is server-authoritative, not derived from a client number.
      const rejections = dropped.map((record) => ({
        sourceSystem: state.sourceCode,
        sourceEntityType: state.targetType,
        externalId: record.externalId === "" ? undefined : record.externalId,
        errorCode: "mapping-rejected",
        errorMessage: record.fieldErrors[0]?.message ?? "строка не прошла проверку сопоставления",
      }));
      const batch = await invoke<AcceptedCommand>("createIngestionBatch", mutationContextWithKey(state.keys.batch), {
        body: { sourceSystem: state.sourceCode, expectedRecordCount: submittedTotal, reason: state.reason },
      });
      createdBatchId = batch.commandId;
      await invoke<AcceptedCommand>("appendSourceRecordsBulk", mutationContextWithKey(state.keys.bulk), {
        body: { batchId: batch.commandId, records, rejections },
      });
      // Close to a terminal, consistent state; the server counts accepted and rejected itself.
      await invoke<AcceptedCommand>("closeIngestionBatch", mutationContextWithKey(state.keys.close), {
        params: { batchId: batch.commandId },
        body: { status: "closed", reason: state.reason },
      });
      patch({ batchId: batch.commandId, submittedCount: submittedTotal, rejectedCount: dropped.length });
      clearKeys();
      setBusy(false);
    } catch (exception) {
      // Never leave the batch open on a partial failure — close it as failed (best effort).
      if (createdBatchId !== "") {
        try {
          await invoke<AcceptedCommand>("closeIngestionBatch", mutationContextWithKey(state.keys.close), {
            params: { batchId: createdBatchId },
            body: { status: "failed", reason: state.reason },
          });
        } catch {
          /* best effort */
        }
      }
      fail(messageOf(exception));
    }
  }

  return (
    <Panel>
      <ol className="dp-steps">
        {["Источник", "Файл и объект", "Целевой тип", "Сопоставление", "Загрузка"].map((label, index) => (
          <li key={label} className={step === index + 1 ? "active" : step > index + 1 ? "done" : ""}>
            {index + 1}. {label}
          </li>
        ))}
      </ol>
      {error === "" ? null : <div className="dp-error">{error}</div>}

      {step === 1 ? (
        <div>
          <div className="dp-filters">
            <Field label="Название *">
              <input value={state.name} placeholder="1С ERP" onChange={(event) => patch({ name: event.target.value })} />
            </Field>
            <Field label="Описание">
              <input value={state.description} onChange={(event) => patch({ description: event.target.value })} />
            </Field>
            <Field label="Тип подключения *">
              <select value={state.connectionType} onChange={(event) => patch({ connectionType: event.target.value as ConnectionType })}>
                <option value="csv-file">CSV / файл</option>
                <option value="rest-api" disabled>REST API (появится позже)</option>
              </select>
            </Field>
          </div>
          <Field label="Причина настройки *">
            <input
              value={state.reason}
              placeholder="Например: первичное подключение 1С ERP"
              onChange={(event) => patch({ reason: event.target.value })}
            />
            <span className="dp-field-hint">Причина сохраняется в истории для всех операций этой настройки.</span>
          </Field>
          <div className="dp-actions">
            <button className="dp-button secondary" type="button" onClick={exit}>Отмена</button>
            <button className="dp-button" type="button" disabled={busy} onClick={submitSource}>Далее</button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div>
          <Field label="CSV-файл *">
            <input type="file" accept=".csv,text/csv,text/plain" onChange={(event) => { const file = event.target.files?.[0]; if (file) void onFile(file); }} />
          </Field>
          {state.parsed === undefined ? (
            <p className="dp-field-hint">Кодировка, разделитель и наличие заголовка определяются автоматически; при необходимости поправьте ниже. Файл не покидает браузер.</p>
          ) : (
            <>
              <div className="dp-filters">
                <Field label="Разделитель">
                  <select value={state.parsed.dialect.delimiter} onChange={(event) => reparse({ delimiter: event.target.value })}>
                    <option value=",">запятая</option>
                    <option value=";">точка с запятой</option>
                    <option value={"\t"}>табуляция</option>
                    <option value="|">вертикальная черта</option>
                  </select>
                </Field>
                <Field label="Первая строка — заголовок">
                  <select value={state.parsed.dialect.hasHeader ? "yes" : "no"} onChange={(event) => reparse({ hasHeader: event.target.value === "yes" })}>
                    <option value="yes">Да</option>
                    <option value="no">Нет</option>
                  </select>
                </Field>
                <Field label="Название объекта *">
                  <input value={state.objectName} placeholder="Контрагенты" onChange={(event) => patch({ objectName: event.target.value })} />
                </Field>
              </div>
              <h3>Обнаруженные колонки</h3>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead><tr><th>Колонка</th><th>Тип (можно изменить)</th><th>Примеры</th></tr></thead>
                  <tbody>
                    {state.columnDrafts.map((column, index) => (
                      <tr key={column.name}>
                        <td>{column.name}</td>
                        <td>
                          <select value={column.type} onChange={(event) => setState((prev) => ({ ...prev, columnDrafts: prev.columnDrafts.map((draft, i) => i === index ? { ...draft, type: event.target.value as SourceColumnDraft["type"] } : draft) }))}>
                            {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                          </select>
                        </td>
                        <td>{column.samples.join(", ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h3>Первые строки</h3>
              <PreviewRows parsed={state.parsed} limit={5} />
            </>
          )}
          <div className="dp-actions">
            <button className="dp-button secondary" type="button" onClick={() => setStep(1)}>Назад</button>
            <button className="dp-button" type="button" disabled={busy || state.parsed === undefined} onClick={submitObject}>Далее</button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div>
          <Field label="Целевой тип сущности *">
            <EntityTypeSelect value={state.targetType} onChange={(value) => void chooseTarget(value)} autoSelect={false} />
          </Field>
          <p className="dp-field-hint">Данные будут превращены в мастер-записи выбранного типа и пройдут сопоставление/дедупликацию.</p>
          <div className="dp-actions">
            <button className="dp-button secondary" type="button" onClick={() => setStep(2)}>Назад</button>
            <button className="dp-button" type="button" disabled={state.targetType === "" || state.attributes.length === 0} onClick={() => setStep(4)}>Далее</button>
          </div>
        </div>
      ) : null}

      {step === 4 ? (
        <MappingStep
          state={state}
          setRow={setRow}
          busy={busy}
          onBack={() => setStep(3)}
          onActivate={activate}
        />
      ) : null}

      {step === 5 ? (
        <LoadStep state={state} busy={busy} onRun={runLoad} />
      ) : null}
    </Panel>
  );
}

function MappingStep(props: Readonly<{
  state: WizardState;
  setRow: (index: number, values: Partial<MappingRow>) => void;
  busy: boolean;
  onBack: () => void;
  onActivate: () => void;
}>) {
  const { state } = props;
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const validation = validateMapping(state.rows, state.attributes);
  const targetOptions = [
    { value: EXTERNAL_ID_TARGET, label: EXTERNAL_ID_LABEL },
    ...state.attributes.map((attribute) => ({ value: attribute.name, label: attributeLabel(attribute.name) })),
  ];
  const sampleValues = state.parsed !== undefined && state.parsed.rows[0] !== undefined
    ? rowValues(state.parsed.columns, state.parsed.rows[0])
    : {};

  const canActivate = validation.errors.length === 0 && (validation.warnings.length === 0 || confirmWarnings);

  return (
    <div>
      <p className="dp-field-hint">Свяжите колонки источника с атрибутами модели «{entityTypeLabel(state.targetType)}». Выберите одну колонку как «Внешний ID».</p>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead>
            <tr><th>Колонка</th><th>Пример</th><th>Тип</th><th>Целевой атрибут</th><th>Преобразование</th><th>Результат</th></tr>
          </thead>
          <tbody>
            {state.rows.map((row, index) => {
              const draft = state.columnDrafts.find((column) => column.name === row.sourceColumn);
              const transform = (row.transform ?? "none") as TransformId;
              const spec = TRANSFORMS.find((item) => item.id === transform);
              const preview = state.parsed !== undefined ? buildRecordCell(sampleValues[row.sourceColumn] ?? "", transform, row.params) : "";
              return (
                <tr key={row.sourceColumn}>
                  <td>{row.sourceColumn}</td>
                  <td>{draft?.samples[0] ?? "—"}</td>
                  <td>{draft?.type ?? "string"}</td>
                  <td>
                    <select value={row.ignore ? "__ignore__" : row.targetAttribute ?? ""} onChange={(event) => {
                      const value = event.target.value;
                      if (value === "__ignore__") props.setRow(index, { ignore: true, targetAttribute: "" });
                      else props.setRow(index, { ignore: false, targetAttribute: value });
                    }}>
                      <option value="">— не сопоставлять —</option>
                      <option value="__ignore__">игнорировать колонку</option>
                      {targetOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  </td>
                  <td>
                    <select value={transform} disabled={row.ignore === true} onChange={(event) => props.setRow(index, { transform: event.target.value })}>
                      {TRANSFORMS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                    {spec?.needsFormat ? (
                      <select value={typeof row.params?.["format"] === "string" ? (row.params["format"] as string) : "iso"} onChange={(event) => props.setRow(index, { params: { ...row.params, format: event.target.value } })}>
                        {DATE_FORMATS.map((format) => <option key={format.id} value={format.id}>{format.label}</option>)}
                      </select>
                    ) : null}
                    {spec?.needsDefault ? (
                      <input placeholder="значение" value={typeof row.params?.["default"] === "string" ? (row.params["default"] as string) : ""} onChange={(event) => props.setRow(index, { params: { ...row.params, default: event.target.value } })} />
                    ) : null}
                  </td>
                  <td>{preview}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {validation.errors.length > 0 ? (
        <div className="dp-error">
          <b>Ошибки (блокируют активацию):</b>
          <ul>{validation.errors.map((message) => <li key={message}>{message}</li>)}</ul>
        </div>
      ) : null}
      {validation.warnings.length > 0 ? (
        <div className="dp-inline-reason">
          <b>Предупреждения:</b>
          <ul>{validation.warnings.map((message) => <li key={message}>{message}</li>)}</ul>
          <label><input type="checkbox" checked={confirmWarnings} onChange={(event) => setConfirmWarnings(event.target.checked)} /> Понимаю предупреждения и хочу продолжить</label>
        </div>
      ) : null}

      <DryRun state={state} />

      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy || !canActivate} onClick={props.onActivate}>Сохранить и активировать</button>
      </div>
    </div>
  );
}

function DryRun(props: Readonly<{ state: WizardState }>) {
  const [open, setOpen] = useState(false);
  const { state } = props;
  if (state.parsed === undefined) return null;
  const records = state.parsed.rows.map((row) => buildRecord(rowValues(state.parsed!.columns, row), state.rows, state.attributes));
  const ready = records.filter((record) => record.status === "ready").length;
  const rejected = records.filter((record) => record.status === "rejected").length;

  return (
    <div style={{ marginTop: 12 }}>
      <div className="dp-actions" style={{ marginTop: 0 }}>
        <button className="dp-button secondary" type="button" onClick={() => setOpen(!open)}>
          {open ? "Скрыть проверку" : "Проверить на данных (dry run)"}
        </button>
        <span className="dp-meta">Принято: {ready} · Отклонено: {rejected} · Всего: {records.length} · (записи не создаются)</span>
      </div>
      {open ? (
        <div className="dp-table-scroll">
          <table className="dp-table">
            <thead><tr><th>Строка</th><th>Внешний ID</th><th>Итоговое значение</th><th>Статус</th></tr></thead>
            <tbody>
              {records.slice(0, 15).map((record, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td>{record.externalId || "—"}</td>
                  <td>{record.fieldErrors.length > 0 ? record.fieldErrors.map((fieldError) => `${fieldError.field}: ${fieldError.message}`).join("; ") : Object.entries(record.payload).map(([key, value]) => `${attributeLabel(key)}=${String(value)}`).join(", ")}</td>
                  <td><Badge tone={record.status === "ready" ? "ok" : record.status === "warning" ? "warn" : "danger"}>{record.status === "ready" ? "готово" : record.status === "warning" ? "предупреждение" : "отклонено"}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function LoadStep(props: Readonly<{ state: WizardState; busy: boolean; onRun: () => void }>) {
  const { state } = props;
  const batchQuery = useApiQuery(
    () => state.batchId === "" ? Promise.resolve<IngestionBatch | null>(null) : invoke<IngestionBatch>("getIngestionBatch", readContext(), { params: { batchId: state.batchId } }),
    [state.batchId],
  );

  return (
    <div>
      <p className="dp-field-hint">Сопоставление активировано. Запустите загрузку — записи пройдут обработку (поиск дублей и расчёт мастер-записей).</p>
      {state.batchId === "" ? (
        <div className="dp-actions">
          <button className="dp-button" type="button" disabled={props.busy} onClick={props.onRun}>Запустить загрузку</button>
        </div>
      ) : (
        <>
          <div className="dp-golden-banner">
            <span className="dp-task-icon ok" aria-hidden="true">✓</span>
            <div>
              <b>Загрузка запущена</b>
              <small>Партия создана; данные обрабатываются. Мастер-записи появляются после поиска дублей.</small>
            </div>
          </div>
          <QueryView state={batchQuery.state}>
            {(batch) => (
              <div className="dp-metrics">
                <Metric value={String(batch === null ? state.submittedCount : batch.submittedCount)} label="Всего строк" />
                <Metric value={String(batch === null ? state.submittedCount - state.rejectedCount : batch.acceptedCount)} label="Принято" />
                <Metric value={String(batch === null ? state.rejectedCount : batch.rejectedCount)} label="Отклонено" />
                <Metric value={batch === null ? "—" : batch.status === "closed" ? "Завершена" : batch.status} label="Партия" />
              </div>
            )}
          </QueryView>
          <div className="dp-actions">
            <button className="dp-button" type="button" onClick={() => navigate("/entities")}>Открыть мастер-записи</button>
            <button className="dp-button secondary" type="button" onClick={() => batchQuery.reload()}>Обновить результат</button>
          </div>
        </>
      )}
    </div>
  );
}

function Metric(props: Readonly<{ value: string; label: string }>) {
  return (
    <div className="dp-metric">
      <div className="dp-metric-value">{props.value}</div>
      <div className="dp-metric-label">{props.label}</div>
    </div>
  );
}

function PreviewRows(props: Readonly<{ parsed: ParsedCsv; limit: number }>) {
  return (
    <div className="dp-table-scroll">
      <table className="dp-table">
        <thead><tr>{props.parsed.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
        <tbody>
          {props.parsed.rows.slice(0, props.limit).map((row, index) => (
            <tr key={index}>{props.parsed.columns.map((column, columnIndex) => <td key={column}>{row[columnIndex] ?? ""}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function buildRecordCell(raw: string, transform: TransformId, params?: Record<string, unknown>): string {
  const result = applyTransform(transform, raw, params);
  if (result.error !== undefined) return `⚠ ${result.error}`;
  return result.value === null || result.value === undefined ? "—" : String(result.value);
}

function rowValues(columns: readonly string[], row: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  columns.forEach((column, index) => { values[column] = row[index] ?? ""; });
  return values;
}

function rebuildText(parsed: ParsedCsv): string {
  const escape = (cell: string) => (/[",\n;\t|]/u.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell);
  const delimiter = parsed.dialect.delimiter;
  const header = parsed.dialect.hasHeader ? [parsed.columns.map(escape).join(delimiter)] : [];
  const body = parsed.rows.map((row) => row.map(escape).join(delimiter));
  return [...header, ...body].join("\n");
}

function messageOf(exception: unknown): string {
  if (exception !== null && typeof exception === "object" && "title" in exception) {
    const problem = exception as { title?: string; detail?: string };
    return problem.detail ?? problem.title ?? "Ошибка";
  }
  return exception instanceof Error ? exception.message : "Неизвестная ошибка";
}
