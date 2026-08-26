import { useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { mutationContextWithKey, readContext } from "../../platform/session";
import type {
  AcceptedCommand,
  ConnectionType,
  ConnectorAbsencePage,
  ConnectorPreview,
  ConnectorPreviewRow,
  ConnectorRunPage,
  IngestionBatch,
  MappingRow,
  ModelDefinition,
  SourceObjectPage,
  SourceSystemPage,
} from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { useModelCatalog } from "../../shared/model-presentation";
import { Badge, EmptyState, Field, Panel, QueryView } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { checksumOf } from "../../shared/checksum";
import { describeColumns, parseCsv, type ParsedCsv, type SourceColumnDraft } from "./csv";
import { TRANSFORMS, DATE_FORMATS, applyTransform, type TransformId } from "./transforms";
import {
  EXTERNAL_ID_LABEL,
  EXTERNAL_ID_TARGET,
  buildRecord,
  modelAttributeLabel,
  modelAttributes,
  validateMapping,
  type ModelAttribute,
} from "./mapping";

export type OnboardingScreenProps = Readonly<{ route: Route }>;

const CONNECTION_LABELS: Record<ConnectionType, string> = {
  "csv-file": "CSV / файл",
  "rest-api": "REST API",
  "jdbc-pull": "База данных (JDBC: PostgreSQL / MS SQL)",
  "file-sftp": "SFTP / файл",
  "file-s3": "S3 / объектное хранилище",
  "file-smb": "SMB / сетевая папка",
};

const FILE_FORMATS = [
  { value: "csv", label: "CSV" },
  { value: "tsv", label: "TSV" },
  { value: "xlsx", label: "Excel (XLSX)" },
  { value: "json", label: "JSON (массив объектов)" },
  { value: "ndjson", label: "NDJSON (JSON по строкам)" },
] as const;

type Step = 1 | 2 | 3 | 4 | 5;

// One stable idempotency key per logical operation, generated once per wizard run. A user/network retry
// of the same step reuses its key, so the server dedupes instead of creating a second source/object/
// mapping/batch.
type OpKeys = Readonly<{
  source: string;
  transport: string;
  object: string;
  mapping: string;
  activate: string;
  load: string;
}>;

function freshKeys(): OpKeys {
  return {
    source: crypto.randomUUID(),
    transport: crypto.randomUUID(),
    object: crypto.randomUUID(),
    mapping: crypto.randomUUID(),
    activate: crypto.randomUUID(),
    load: crypto.randomUUID(),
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
      const ids = ["source", "transport", "object", "mapping", "activate", "load"] as const;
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

function rotateKeys(): OpKeys {
  const keys = freshKeys();
  window.sessionStorage.setItem(KEYS_STORAGE, JSON.stringify(keys));
  return keys;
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
  jdbcUrl: string;
  jdbcUsername: string;
  jdbcSecretRef: string;
  jdbcQuery: string;
  scheduleSeconds: string;
  freshnessExpectedSeconds: string;
  sftpHost: string;
  sftpPort: string;
  sftpRemotePath: string;
  smbHost: string;
  smbPort: string;
  smbShare: string;
  smbRemotePath: string;
  delimiter: string;
  hasHeader: boolean;
  format: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3ObjectKey: string;
  s3AccessKey: string;
  s3SecretRef: string;
  restUrl: string;
  restSecretRef: string;
  restArrayPath: string;
  restNextPagePath: string;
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
  connectorRunQueued: boolean;
};

const EMPTY: WizardState = {
  keys: freshKeys(),
  reason: "",
  name: "",
  description: "",
  connectionType: "csv-file",
  columnDrafts: [],
  objectName: "",
  jdbcUrl: "",
  jdbcUsername: "",
  jdbcSecretRef: "",
  jdbcQuery: "",
  scheduleSeconds: "3600",
  freshnessExpectedSeconds: "7200",
  sftpHost: "",
  sftpPort: "22",
  sftpRemotePath: "",
  smbHost: "",
  smbPort: "445",
  smbShare: "",
  smbRemotePath: "",
  delimiter: ",",
  hasHeader: true,
  format: "csv",
  s3Endpoint: "",
  s3Region: "us-east-1",
  s3Bucket: "",
  s3ObjectKey: "",
  s3AccessKey: "",
  s3SecretRef: "",
  restUrl: "",
  restSecretRef: "",
  restArrayPath: "",
  restNextPagePath: "",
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
  connectorRunQueued: false,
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
                        <small className="dp-source-chip dp-block">код {item.code}</small>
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
  const [activeObjectId, setActiveObjectId] = useState("");
  const [error, setError] = useState("");
  const objects = useApiQuery(
    () => invoke<SourceObjectPage>("listSourceObjects", readContext(), { params: { sourceSystemId: props.id } }),
    [props.id],
  );
  const runsQuery = useApiQuery(
    () => activeObjectId === ""
      ? Promise.resolve<ConnectorRunPage>({ items: [] })
      : invoke<ConnectorRunPage>("listConnectorRuns", readContext(), { params: { sourceSystemId: props.id, sourceObjectId: activeObjectId } }),
    [activeObjectId, props.id],
  );
  const absencesQuery = useApiQuery(
    () => activeObjectId === ""
      ? Promise.resolve<ConnectorAbsencePage>({ items: [] })
      : invoke<ConnectorAbsencePage>("listConnectorAbsences", readContext(), { params: { sourceSystemId: props.id, sourceObjectId: activeObjectId } }),
    [activeObjectId, props.id],
  );
  async function runNow(objectId: string) {
    setError("");
    try {
      await invoke<AcceptedCommand>("enqueueConnectorRun", mutationContextWithKey(crypto.randomUUID()), {
        params: { sourceSystemId: props.id, sourceObjectId: objectId },
        body: { reason: "ручной запуск из консоли источников" },
      });
      setActiveObjectId(objectId);
      runsQuery.reload();
      let attempts = 0;
      const refresh = () => {
        attempts += 1;
        if (attempts > 24) return;
        window.setTimeout(() => {
          runsQuery.reload();
          refresh();
        }, 1500);
      };
      refresh();
    } catch (exception) {
      setError(messageOf(exception));
    }
  }
  return (
    <div>
      <div className="dp-actions dp-mt-0 dp-mb-s">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>← К источникам</button>
      </div>
      {error === "" ? null : <div className="dp-error">{error}</div>}
      <Panel title={`Источник: ${props.name}`}>
        <p className="dp-caption">Объекты источника (например, файлы или ресурсы) и обнаруженные в них колонки.</p>
        <QueryView state={objects.state}>
          {(page) =>
            page.items.length === 0 ? (
              <EmptyState title="Объектов пока нет" message="Добавьте объект источника через мастер создания." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead><tr><th>Объект</th><th>Колонки</th><th>Создан</th><th>Действия</th></tr></thead>
                  <tbody>
                    {page.items.map((object) => (
                      <tr key={object.id}>
                        <td>{object.name}</td>
                        <td>{object.columns.map((column) => column.name).join(", ")}</td>
                        <td>{new Date(object.createdAt).toLocaleString("ru-RU")}</td>
                        <td>
                          <button className="dp-button secondary" type="button" onClick={() => void runNow(object.id)}>
                            Запустить загрузку
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </QueryView>
      </Panel>
      {activeObjectId === "" ? null : (
        <Panel title="История прогонов коннектора">
          <QueryView state={runsQuery.state}>
            {(runs) => runs.items.length === 0 ? (
              <EmptyState title="Прогонов пока нет" message="Запустите загрузку — каждая попытка появится здесь с результатом." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead><tr><th>Событие</th><th>Причина</th><th>Ошибка</th><th>Когда</th></tr></thead>
                  <tbody>
                    {runs.items.map((run) => (
                      <tr key={run.id}>
                        <td><Badge tone={run.eventType === "run.succeeded" ? "ok" : run.eventType === "run.failed" ? "danger" : "info"}>{run.eventType}</Badge></td>
                        <td>{run.reason}</td>
                        <td>{run.errorMessage ?? "—"}</td>
                        <td>{new Date(run.occurredAt).toLocaleString("ru-RU")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </QueryView>
        </Panel>
      )}
      {activeObjectId === "" ? null : (
        <Panel title="Отсутствия в полном срезе">
          <p className="dp-caption">Запись, которая была в предыдущем срезе, но пропала из нового, отмечена issue. Система сама не удаляет мастер-данные: решение принимает стюард.</p>
          <QueryView state={absencesQuery.state}>
            {(absences) => absences.items.length === 0 ? (
              <EmptyState title="Отсутствий нет" message="Все записи последнего среза совпадают с предыдущим." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead><tr><th>Внешний ID</th><th>Статус</th><th>Когда</th></tr></thead>
                  <tbody>
                    {absences.items.map((absence) => (
                      <tr key={absence.id}>
                        <td>{absence.externalId}</td>
                        <td><Badge tone="danger">{absence.status}</Badge></td>
                        <td>{new Date(absence.createdAt).toLocaleString("ru-RU")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </QueryView>
        </Panel>
      )}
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
      if (isIdempotencyConflict(exception)) {
        patch({ keys: rotateKeys() });
        fail("Этот шаг уже выполнялся с другими полями (например, после перезагрузки страницы). Источник мог быть создан — проверьте список источников; если создаёте заново, нажмите «Далее» ещё раз.");
      } else {
        fail(messageOf(exception));
      }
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

  // JDBC pull: persist the transport passport (URL, username, secret reference and read-only query)
  // through the real API, then continue to the target type and mapping steps. The password itself is
  // never sent to the API — only the secret reference is stored.
  async function submitTransport() {
    setError("");
    if (state.columnDrafts.length === 0) return fail("Добавьте хотя бы одну колонку объекта источника");
    let transportConfig: Record<string, unknown>;
    if (state.connectionType === "file-sftp") {
      if (state.sftpHost.trim() === "" || state.jdbcUsername.trim() === "" || state.jdbcSecretRef.trim() === "" || state.sftpRemotePath.trim() === "") {
        return fail("Заполните хост, пользователя, ссылку на секрет и путь к файлу");
      }
      transportConfig = {
        host: state.sftpHost.trim(),
        port: Number(state.sftpPort),
        username: state.jdbcUsername.trim(),
        secretRef: state.jdbcSecretRef.trim(),
        remotePath: state.sftpRemotePath.trim(),
        format: state.format,
        ...(["csv", "tsv"].includes(state.format) ? { delimiter: state.format === "tsv" ? "\t" : state.delimiter || ",", hasHeader: state.hasHeader } : {}),
      };
    } else if (state.connectionType === "file-s3") {
      if (state.s3Endpoint.trim() === "" || state.s3Bucket.trim() === "" || state.s3ObjectKey.trim() === ""
          || state.s3AccessKey.trim() === "" || state.s3SecretRef.trim() === "") {
        return fail("Заполните endpoint, бакет, путь к объекту, ключ доступа и ссылку на секрет");
      }
      transportConfig = {
        endpoint: state.s3Endpoint.trim(),
        region: state.s3Region.trim() || "us-east-1",
        bucket: state.s3Bucket.trim(),
        objectKey: state.s3ObjectKey.trim(),
        accessKey: state.s3AccessKey.trim(),
        secretRef: state.s3SecretRef.trim(),
        format: state.format,
        ...(["csv", "tsv"].includes(state.format) ? { delimiter: state.format === "tsv" ? "\t" : state.delimiter || ",", hasHeader: state.hasHeader } : {}),
      };
    } else if (state.connectionType === "file-smb") {
      if (state.smbHost.trim() === "" || state.smbShare.trim() === "" || state.smbRemotePath.trim() === ""
          || state.jdbcUsername.trim() === "" || state.jdbcSecretRef.trim() === "") {
        return fail("Заполните хост, общий ресурс, путь к файлу, пользователя и ссылку на секрет");
      }
      transportConfig = {
        host: state.smbHost.trim(),
        port: Number(state.smbPort),
        share: state.smbShare.trim(),
        remotePath: state.smbRemotePath.trim(),
        username: state.jdbcUsername.trim(),
        secretRef: state.jdbcSecretRef.trim(),
        format: state.format,
        ...(["csv", "tsv"].includes(state.format) ? { delimiter: state.format === "tsv" ? "\t" : state.delimiter || ",", hasHeader: state.hasHeader } : {}),
      };
    } else if (state.connectionType === "rest-api") {
      if (state.restUrl.trim() === "" || state.restSecretRef.trim() === "") {
        return fail("Заполните URL и ссылку на секрет");
      }
      transportConfig = {
        url: state.restUrl.trim(),
        secretRef: state.restSecretRef.trim(),
        ...(state.restArrayPath.trim() === "" ? {} : { arrayPath: state.restArrayPath.trim() }),
        ...(state.restNextPagePath.trim() === "" ? {} : { nextPagePath: state.restNextPagePath.trim() }),
      };
    } else {
      if (state.jdbcUrl.trim() === "" || state.jdbcUsername.trim() === "" || state.jdbcSecretRef.trim() === "" || state.jdbcQuery.trim() === "") {
        return fail("Заполните адрес, пользователя, ссылку на секрет и SQL-запрос");
      }
      if (state.jdbcQuery.includes(";")) return fail("Разрешён только один read-only SELECT-запрос");
      transportConfig = {
        jdbcUrl: state.jdbcUrl.trim(),
        username: state.jdbcUsername.trim(),
        secretRef: state.jdbcSecretRef.trim(),
        query: state.jdbcQuery.trim(),
      };
    }
    setBusy(true);
    try {
      await invoke<AcceptedCommand>("saveSourceTransport", mutationContextWithKey(state.keys.transport), {
        params: { sourceSystemId: state.sourceSystemId },
        body: {
          transportConfig,
          scheduleSeconds: Number(state.scheduleSeconds),
          freshnessExpectedSeconds: Number(state.freshnessExpectedSeconds),
          reason: state.reason,
        },
      });
      const created = await invoke<AcceptedCommand>("createSourceObject", mutationContextWithKey(state.keys.object), {
        params: { sourceSystemId: state.sourceSystemId },
        body: {
          name: state.objectName || (state.connectionType === "file-s3"
            ? state.s3ObjectKey.trim().split("/").pop() ?? "S3 объект"
            : state.connectionType === "file-smb"
              ? state.smbRemotePath.trim().split("/").pop() ?? "SMB файл"
              : state.connectionType === "rest-api"
                ? new URL(state.restUrl.trim()).pathname.split("/").filter(Boolean).pop() ?? "REST объект"
              : state.jdbcQuery.trim().replace(/\s+/gu, " ").slice(0, 80)),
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
      let rows: MappingRow[];
      if (state.connectionType !== "csv-file" && state.sourceObjectId !== "") {
        const suggestionPage = await invoke<{
          items: readonly { sourceColumn: string; targetAttribute: string; transform: string; confidence: number }[];
        }>("suggestMapping", readContext(), {
          query: { sourceObjectId: state.sourceObjectId, targetEntityType: modelId },
        });
        const byColumn = new Map((suggestionPage.items ?? []).map((item) => [item.sourceColumn, item]));
        rows = state.columnDrafts.map((column) => {
          const suggestion = byColumn.get(column.name);
          const target = suggestion?.targetAttribute ?? "";
          if (target === "__externalId__" || attributes.some((attribute) => attribute.name === target)) {
            return {
              sourceColumn: column.name,
              targetAttribute: target,
              transform: suggestion?.transform ?? "none",
              ignore: false,
            };
          }
          return { sourceColumn: column.name, targetAttribute: "", transform: "none", ignore: false };
        });
      } else {
        rows = state.columnDrafts.map((column) => {
        const match = attributes.find((attribute) => attribute.name.toLowerCase() === column.name.toLowerCase());
        return { sourceColumn: column.name, targetAttribute: match?.name ?? "", transform: "none", ignore: false };
        });
      }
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

  // Step 5 -> real load: transform each row through the active mapping and hand the whole batch to the
  // server in ONE atomic call. The server registers, appends, records rejections and closes the batch in
  // a single transaction — so terminalization is not a client responsibility and a failure leaves no
  // half-open batch. Idempotent on one key: a reload/retry replays to the same closed batch.
  async function runLoad() {
    setError("");
    if (state.parsed === undefined) {
      if (state.connectionType === "csv-file") return;
      setBusy(true);
      try {
        await invoke<AcceptedCommand>("enqueueConnectorRun", mutationContextWithKey(state.keys.load), {
          params: { sourceSystemId: state.sourceSystemId, sourceObjectId: state.sourceObjectId },
          body: { reason: state.reason },
        });
        patch({ connectorRunQueued: true });
        clearKeys();
        setBusy(false);
      } catch (exception) {
        fail(messageOf(exception));
      }
      return;
    }
    setBusy(true);
    const built = state.parsed.rows
      .map((row) => rowValues(state.parsed!.columns, row))
      .map((values) => buildRecord(values, state.rows, state.attributes));
    const ready = built.filter((record) => record.status !== "rejected");
    const dropped = built.filter((record) => record.status === "rejected");
    try {
      const records = await Promise.all(
        ready.map(async (record) => ({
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
        sourceEntityType: state.targetType,
        externalId: record.externalId === "" ? undefined : record.externalId,
        errorCode: "mapping-rejected",
        errorMessage: record.fieldErrors[0]?.message ?? "строка не прошла проверку сопоставления",
      }));
      const batch = await invoke<AcceptedCommand>("loadIngestionBatch", mutationContextWithKey(state.keys.load), {
        body: { sourceSystem: state.sourceCode, records, rejections, reason: state.reason },
      });
      patch({ batchId: batch.commandId, submittedCount: ready.length + dropped.length, rejectedCount: dropped.length });
      clearKeys();
      setBusy(false);
    } catch (exception) {
      // The load is atomic server-side: on failure nothing was written, so there is no batch to
      // terminalize from here — just surface the error.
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
                <option value="rest-api">REST API (JSON poll)</option>
                <option value="jdbc-pull">База данных (JDBC: PostgreSQL / MS SQL)</option>
                <option value="file-sftp">SFTP / файл</option>
                <option value="file-s3">S3 / объектное хранилище</option>
                <option value="file-smb">SMB / сетевая папка</option>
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
        state.connectionType === "file-sftp" ? (
          <SftpTransportStep
            state={state}
            patch={patch}
            busy={busy}
            onBack={() => setStep(1)}
            onSave={submitTransport}
          />
        ) : state.connectionType === "file-s3" ? (
          <S3TransportStep
            state={state}
            patch={patch}
            busy={busy}
            onBack={() => setStep(1)}
            onSave={submitTransport}
          />
        ) : state.connectionType === "file-smb" ? (
          <SmbTransportStep
            state={state}
            patch={patch}
            busy={busy}
            onBack={() => setStep(1)}
            onSave={submitTransport}
          />
        ) : state.connectionType === "rest-api" ? (
          <RestTransportStep
            state={state}
            patch={patch}
            busy={busy}
            onBack={() => setStep(1)}
            onSave={submitTransport}
          />
        ) : state.connectionType === "jdbc-pull" ? (
          <JdbcTransportStep
            state={state}
            patch={patch}
            busy={busy}
            onBack={() => setStep(1)}
            onSave={submitTransport}
          />
        ) : (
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
        )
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
        <LoadStep state={state} busy={busy} onRun={runLoad} onDone={exit} />
      ) : null}
    </Panel>
  );
}

function SftpTransportStep(props: Readonly<{
  state: WizardState;
  patch: (values: Partial<WizardState>) => void;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}>) {
  const { state, patch } = props;
  const setDraft = (index: number, values: Partial<SourceColumnDraft>) => {
    patch({ columnDrafts: state.columnDrafts.map((draft, i) => (i === index ? { ...draft, ...values } : draft)) });
  };
  const addDraft = () => {
    patch({ columnDrafts: [...state.columnDrafts, { name: `column_${state.columnDrafts.length + 1}`, type: "string", samples: [] }] });
  };
  const removeDraft = (index: number) => {
    patch({ columnDrafts: state.columnDrafts.filter((_, i) => i !== index) });
  };
  return (
    <div>
      <p className="dp-field-hint">
        Укажите SFTP-источник и файл. Пароль никуда не отправляется: в системе хранится только ссылка на секрет.
      </p>
      <div className="dp-filters">
        <Field label="Формат файла *">
          <select value={state.format} onChange={(event) => patch({ format: event.target.value })}>
            {FILE_FORMATS.map((format) => <option key={format.value} value={format.value}>{format.label}</option>)}
          </select>
        </Field>
        <Field label="Хост *">
          <input value={state.sftpHost} placeholder="sftp.example.local" onChange={(event) => patch({ sftpHost: event.target.value })} />
        </Field>
        <Field label="Порт *">
          <input type="number" min={1} max={65535} value={state.sftpPort} onChange={(event) => patch({ sftpPort: event.target.value })} />
        </Field>
        <Field label="Пользователь *">
          <input value={state.jdbcUsername} placeholder="readonly_user" onChange={(event) => patch({ jdbcUsername: event.target.value })} />
        </Field>
        <Field label="Ссылка на секрет *">
          <input value={state.jdbcSecretRef} placeholder="SFTP_READONLY" onChange={(event) => patch({ jdbcSecretRef: event.target.value })} />
          <span className="dp-field-hint">Значение берётся из DATAPULSE_CONNECTOR_SECRET_{"{REF}"} в окружении.</span>
        </Field>
        <Field label="Путь к файлу *">
          <input value={state.sftpRemotePath} placeholder="/exports/counterparties.csv" onChange={(event) => patch({ sftpRemotePath: event.target.value })} />
        </Field>
        {["csv", "tsv"].includes(state.format) ? (
          <>
            <Field label="Разделитель *">
              <input value={state.format === "tsv" ? "\t" : state.delimiter} maxLength={1} disabled={state.format === "tsv"}
                onChange={(event) => patch({ delimiter: event.target.value })} />
            </Field>
            <Field label="Первая строка — заголовок">
              <select value={state.hasHeader ? "yes" : "no"} onChange={(event) => patch({ hasHeader: event.target.value === "yes" })}>
                <option value="yes">Да</option>
                <option value="no">Нет</option>
              </select>
            </Field>
          </>
        ) : null}
        <Field label="Интервал, секунд *">
          <input type="number" min={1} value={state.scheduleSeconds} onChange={(event) => patch({ scheduleSeconds: event.target.value })} />
        </Field>
        <Field label="Ожидание свежести, секунд *">
          <input type="number" min={1} value={state.freshnessExpectedSeconds} onChange={(event) => patch({ freshnessExpectedSeconds: event.target.value })} />
        </Field>
      </div>
      <h3>Колонки объекта источника</h3>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead><tr><th>Имя колонки</th><th>Тип</th><th></th></tr></thead>
          <tbody>
            {state.columnDrafts.map((draft, index) => (
              <tr key={index}>
                <td><input value={draft.name} onChange={(event) => setDraft(index, { name: event.target.value })} /></td>
                <td>
                  <select value={draft.type} onChange={(event) => setDraft(index, { type: event.target.value as SourceColumnDraft["type"] })}>
                    {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                </td>
                <td><button className="dp-button secondary" type="button" onClick={() => removeDraft(index)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={addDraft}>Добавить колонку</button>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy} onClick={props.onSave}>Сохранить и продолжить</button>
      </div>
    </div>
  );
}

function SmbTransportStep(props: Readonly<{
  state: WizardState;
  patch: (values: Partial<WizardState>) => void;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}>) {
  const { state, patch } = props;
  const setDraft = (index: number, values: Partial<SourceColumnDraft>) => {
    patch({ columnDrafts: state.columnDrafts.map((draft, i) => (i === index ? { ...draft, ...values } : draft)) });
  };
  const addDraft = () => {
    patch({ columnDrafts: [...state.columnDrafts, { name: `column_${state.columnDrafts.length + 1}`, type: "string", samples: [] }] });
  };
  const removeDraft = (index: number) => {
    patch({ columnDrafts: state.columnDrafts.filter((_, i) => i !== index) });
  };
  return (
    <div>
      <p className="dp-field-hint">
        Укажите SMB/CIFS сетевую папку и файл. Пароль никуда не отправляется: в системе хранится только ссылка на секрет.
      </p>
      <div className="dp-filters">
        <Field label="Формат файла *">
          <select value={state.format} onChange={(event) => patch({ format: event.target.value })}>
            {FILE_FORMATS.map((format) => <option key={format.value} value={format.value}>{format.label}</option>)}
          </select>
        </Field>
        <Field label="Хост *">
          <input value={state.smbHost} placeholder="files.example.local" onChange={(event) => patch({ smbHost: event.target.value })} />
        </Field>
        <Field label="Порт *">
          <input type="number" min={1} max={65535} value={state.smbPort} onChange={(event) => patch({ smbPort: event.target.value })} />
        </Field>
        <Field label="Общий ресурс (share) *">
          <input value={state.smbShare} placeholder="share" onChange={(event) => patch({ smbShare: event.target.value })} />
        </Field>
        <Field label="Путь к файлу внутри share *">
          <input value={state.smbRemotePath} placeholder="counterparties.csv" onChange={(event) => patch({ smbRemotePath: event.target.value })} />
        </Field>
        <Field label="Пользователь *">
          <input value={state.jdbcUsername} placeholder="readonly_user" onChange={(event) => patch({ jdbcUsername: event.target.value })} />
        </Field>
        <Field label="Ссылка на секрет *">
          <input value={state.jdbcSecretRef} placeholder="SMB_READONLY" onChange={(event) => patch({ jdbcSecretRef: event.target.value })} />
          <span className="dp-field-hint">Значение берётся из DATAPULSE_CONNECTOR_SECRET_{"{REF}"} в окружении.</span>
        </Field>
        {["csv", "tsv"].includes(state.format) ? (
          <>
            <Field label="Разделитель *">
              <input value={state.format === "tsv" ? "\t" : state.delimiter} maxLength={1} disabled={state.format === "tsv"}
                onChange={(event) => patch({ delimiter: event.target.value })} />
            </Field>
            <Field label="Первая строка — заголовок">
              <select value={state.hasHeader ? "yes" : "no"} onChange={(event) => patch({ hasHeader: event.target.value === "yes" })}>
                <option value="yes">Да</option>
                <option value="no">Нет</option>
              </select>
            </Field>
          </>
        ) : null}
        <Field label="Интервал, секунд *">
          <input type="number" min={1} value={state.scheduleSeconds} onChange={(event) => patch({ scheduleSeconds: event.target.value })} />
        </Field>
        <Field label="Ожидание свежести, секунд *">
          <input type="number" min={1} value={state.freshnessExpectedSeconds} onChange={(event) => patch({ freshnessExpectedSeconds: event.target.value })} />
        </Field>
      </div>
      <h3>Колонки объекта источника</h3>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead><tr><th>Имя колонки</th><th>Тип</th><th></th></tr></thead>
          <tbody>
            {state.columnDrafts.map((draft, index) => (
              <tr key={index}>
                <td><input value={draft.name} onChange={(event) => setDraft(index, { name: event.target.value })} /></td>
                <td>
                  <select value={draft.type} onChange={(event) => setDraft(index, { type: event.target.value as SourceColumnDraft["type"] })}>
                    {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                </td>
                <td><button className="dp-button secondary" type="button" onClick={() => removeDraft(index)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={addDraft}>Добавить колонку</button>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy} onClick={props.onSave}>Сохранить и продолжить</button>
      </div>
    </div>
  );
}

function S3TransportStep(props: Readonly<{
  state: WizardState;
  patch: (values: Partial<WizardState>) => void;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}>) {
  const { state, patch } = props;
  const setDraft = (index: number, values: Partial<SourceColumnDraft>) => {
    patch({ columnDrafts: state.columnDrafts.map((draft, i) => (i === index ? { ...draft, ...values } : draft)) });
  };
  const addDraft = () => {
    patch({ columnDrafts: [...state.columnDrafts, { name: `column_${state.columnDrafts.length + 1}`, type: "string", samples: [] }] });
  };
  const removeDraft = (index: number) => {
    patch({ columnDrafts: state.columnDrafts.filter((_, i) => i !== index) });
  };
  return (
    <div>
      <p className="dp-field-hint">
        Укажите S3-совместимое хранилище (MinIO, AWS S3) и объект с файлом справочника.
        Секрет никуда не отправляется: в системе хранится только ссылка на секрет.
      </p>
      <div className="dp-filters">
        <Field label="Формат файла *">
          <select value={state.format} onChange={(event) => patch({ format: event.target.value })}>
            {FILE_FORMATS.map((format) => <option key={format.value} value={format.value}>{format.label}</option>)}
          </select>
        </Field>
        <Field label="Endpoint *">
          <input value={state.s3Endpoint} placeholder="http://source-s3:9000" onChange={(event) => patch({ s3Endpoint: event.target.value })} />
        </Field>
        <Field label="Регион">
          <input value={state.s3Region} placeholder="us-east-1" onChange={(event) => patch({ s3Region: event.target.value })} />
        </Field>
        <Field label="Бакет *">
          <input value={state.s3Bucket} placeholder="counterparties" onChange={(event) => patch({ s3Bucket: event.target.value })} />
        </Field>
        <Field label="Путь к объекту *">
          <input value={state.s3ObjectKey} placeholder="exports/counterparties.csv" onChange={(event) => patch({ s3ObjectKey: event.target.value })} />
        </Field>
        <Field label="Ключ доступа *">
          <input value={state.s3AccessKey} placeholder="datapulse" onChange={(event) => patch({ s3AccessKey: event.target.value })} />
        </Field>
        <Field label="Ссылка на секрет *">
          <input value={state.s3SecretRef} placeholder="S3_SECRET" onChange={(event) => patch({ s3SecretRef: event.target.value })} />
          <span className="dp-field-hint">Значение берётся из DATAPULSE_CONNECTOR_SECRET_{"{REF}"} в окружении.</span>
        </Field>
        {["csv", "tsv"].includes(state.format) ? (
          <>
            <Field label="Разделитель *">
              <input value={state.format === "tsv" ? "\t" : state.delimiter} maxLength={1} disabled={state.format === "tsv"}
                onChange={(event) => patch({ delimiter: event.target.value })} />
            </Field>
            <Field label="Первая строка — заголовок">
              <select value={state.hasHeader ? "yes" : "no"} onChange={(event) => patch({ hasHeader: event.target.value === "yes" })}>
                <option value="yes">Да</option>
                <option value="no">Нет</option>
              </select>
            </Field>
          </>
        ) : null}
        <Field label="Интервал, секунд *">
          <input type="number" min={1} value={state.scheduleSeconds} onChange={(event) => patch({ scheduleSeconds: event.target.value })} />
        </Field>
        <Field label="Ожидание свежести, секунд *">
          <input type="number" min={1} value={state.freshnessExpectedSeconds} onChange={(event) => patch({ freshnessExpectedSeconds: event.target.value })} />
        </Field>
      </div>
      <h3>Колонки объекта источника</h3>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead><tr><th>Имя колонки</th><th>Тип</th><th></th></tr></thead>
          <tbody>
            {state.columnDrafts.map((draft, index) => (
              <tr key={index}>
                <td><input value={draft.name} onChange={(event) => setDraft(index, { name: event.target.value })} /></td>
                <td>
                  <select value={draft.type} onChange={(event) => setDraft(index, { type: event.target.value as SourceColumnDraft["type"] })}>
                    {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                </td>
                <td><button className="dp-button secondary" type="button" onClick={() => removeDraft(index)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={addDraft}>Добавить колонку</button>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy} onClick={props.onSave}>Сохранить и продолжить</button>
      </div>
    </div>
  );
}

function JdbcTransportStep(props: Readonly<{
  state: WizardState;
  patch: (values: Partial<WizardState>) => void;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}>) {
  const { state, patch } = props;
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState("");
  const setDraft = (index: number, values: Partial<SourceColumnDraft>) => {
    patch({
      columnDrafts: state.columnDrafts.map((draft, i) => (i === index ? { ...draft, ...values } : draft)),
    });
  };
  const addDraft = () => {
    patch({ columnDrafts: [...state.columnDrafts, { name: `column_${state.columnDrafts.length + 1}`, type: "string", samples: [] }] });
  };
  const removeDraft = (index: number) => {
    patch({ columnDrafts: state.columnDrafts.filter((_, i) => i !== index) });
  };
  async function discoverColumns() {
    if (state.sourceSystemId === "") return;
    if (state.jdbcUrl.trim() === "" || state.jdbcUsername.trim() === ""
        || state.jdbcSecretRef.trim() === "" || state.jdbcQuery.trim() === "") {
      setDiscoverError("Заполните JDBC URL, пользователя, ссылку на секрет и SQL-запрос перед обнаружением.");
      return;
    }
    setDiscoverError("");
    setDiscovering(true);
    try {
      const result = await invoke<{ items: readonly { name: string; jdbcType: string }[] }>(
        "discoverSourceObjectColumnsWithConfig",
        mutationContextWithKey(crypto.randomUUID()),
        {
          params: { sourceSystemId: state.sourceSystemId },
          body: {
            transportConfig: {
              jdbcUrl: state.jdbcUrl.trim(),
              username: state.jdbcUsername.trim(),
              secretRef: state.jdbcSecretRef.trim(),
              query: state.jdbcQuery.trim(),
            },
            reason: "предварительное обнаружение колонок в мастере",
          },
        },
      );
      patch({
        columnDrafts: (result.items ?? []).map((column) => ({
          name: column.name,
          type: column.jdbcType.toLowerCase().includes("int")
            || column.jdbcType.toLowerCase().includes("num")
            || column.jdbcType.toLowerCase().includes("dec")
            || column.jdbcType.toLowerCase().includes("float")
            ? "number"
            : column.jdbcType.toLowerCase().includes("bool") ? "boolean"
            : column.jdbcType.toLowerCase().includes("date") || column.jdbcType.toLowerCase().includes("time") ? "date"
            : "string",
          samples: [],
        })),
        objectName: state.objectName || "Источник JDBC",
      });
    } catch (exception) {
      setDiscoverError(messageOf(exception));
    } finally {
      setDiscovering(false);
    }
  }
  return (
    <div>
      <p className="dp-field-hint">
        Укажите read-only подключение к PostgreSQL или MS SQL Server и SQL-запрос, который вернёт колонки источника.
        Пароль никуда не отправляется: в системе хранится только ссылка на секрет.
      </p>
      <div className="dp-filters">
        <Field label="JDBC URL *">
          <input value={state.jdbcUrl} placeholder="jdbc:postgresql://db:5432/source или jdbc:sqlserver://db:1433;databaseName=source" onChange={(event) => patch({ jdbcUrl: event.target.value })} />
        </Field>
        <Field label="Пользователь *">
          <input value={state.jdbcUsername} placeholder="readonly_user" onChange={(event) => patch({ jdbcUsername: event.target.value })} />
        </Field>
        <Field label="Ссылка на секрет *">
          <input value={state.jdbcSecretRef} placeholder="ERP_READONLY" onChange={(event) => patch({ jdbcSecretRef: event.target.value })} />
          <span className="dp-field-hint">Значение берётся из DATAPULSE_CONNECTOR_SECRET_{"{REF}"} в окружении.</span>
        </Field>
        <Field label="SQL-запрос *">
          <textarea value={state.jdbcQuery} rows={3} placeholder="SELECT id, name, inn FROM counterparties" onChange={(event) => patch({ jdbcQuery: event.target.value })} />
        </Field>
        <Field label="Интервал, секунд *">
          <input type="number" min={1} value={state.scheduleSeconds} onChange={(event) => patch({ scheduleSeconds: event.target.value })} />
        </Field>
        <Field label="Ожидание свежести, секунд *">
          <input type="number" min={1} value={state.freshnessExpectedSeconds} onChange={(event) => patch({ freshnessExpectedSeconds: event.target.value })} />
        </Field>
      </div>
      {discoverError === "" ? null : <div className="dp-error">{discoverError}</div>}
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" disabled={discovering || state.sourceSystemId === ""} onClick={() => void discoverColumns()}>
          {discovering ? "Обнаружение…" : "Обнаружить колонки из источника"}
        </button>
      </div>
      <h3>Колонки объекта источника</h3>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead><tr><th>Имя колонки</th><th>Тип</th><th></th></tr></thead>
          <tbody>
            {state.columnDrafts.map((draft, index) => (
              <tr key={index}>
                <td><input value={draft.name} onChange={(event) => setDraft(index, { name: event.target.value })} /></td>
                <td>
                  <select value={draft.type} onChange={(event) => setDraft(index, { type: event.target.value as SourceColumnDraft["type"] })}>
                    {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                </td>
                <td><button className="dp-button secondary" type="button" onClick={() => removeDraft(index)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={addDraft}>Добавить колонку</button>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy} onClick={props.onSave}>Сохранить и продолжить</button>
      </div>
    </div>
  );
}

function RestTransportStep(props: Readonly<{
  state: WizardState;
  patch: (values: Partial<WizardState>) => void;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}>) {
  const { state, patch } = props;
  const setDraft = (index: number, values: Partial<SourceColumnDraft>) => {
    patch({ columnDrafts: state.columnDrafts.map((draft, i) => (i === index ? { ...draft, ...values } : draft)) });
  };
  const addDraft = () => {
    patch({ columnDrafts: [...state.columnDrafts, { name: `column_${state.columnDrafts.length + 1}`, type: "string", samples: [] }] });
  };
  const removeDraft = (index: number) => {
    patch({ columnDrafts: state.columnDrafts.filter((_, i) => i !== index) });
  };
  return (
    <div>
      <p className="dp-field-hint">
        Укажите JSON API: система выполнит GET с Bearer-токеном из секрета и возьмёт массив объектов
        (при необходимости — по пути, например «items»). Секрет никуда не отправляется: хранится только ссылка.
      </p>
      <div className="dp-filters">
        <Field label="URL *">
          <input value={state.restUrl} placeholder="https://api.example.local/counterparties" onChange={(event) => patch({ restUrl: event.target.value })} />
        </Field>
        <Field label="Ссылка на секрет *">
          <input value={state.restSecretRef} placeholder="API_TOKEN" onChange={(event) => patch({ restSecretRef: event.target.value })} />
          <span className="dp-field-hint">Значение берётся из DATAPULSE_CONNECTOR_SECRET_{"{REF}"} в окружении.</span>
        </Field>
        <Field label="Путь к массиву">
          <input value={state.restArrayPath} placeholder="items (или пусто для корневого массива)" onChange={(event) => patch({ restArrayPath: event.target.value })} />
        </Field>
        <Field label="Путь к следующей странице">
          <input value={state.restNextPagePath} placeholder="nextPage (необязательно)" onChange={(event) => patch({ restNextPagePath: event.target.value })} />
          <span className="dp-field-hint">Система идёт по страницам, пока поле не пустое; лимиты: 1000 страниц, 256 МБ суммарно.</span>
        </Field>
        <Field label="Интервал, секунд *">
          <input type="number" min={1} value={state.scheduleSeconds} onChange={(event) => patch({ scheduleSeconds: event.target.value })} />
        </Field>
        <Field label="Ожидание свежести, секунд *">
          <input type="number" min={1} value={state.freshnessExpectedSeconds} onChange={(event) => patch({ freshnessExpectedSeconds: event.target.value })} />
        </Field>
      </div>
      <h3>Колонки объекта источника</h3>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead><tr><th>Имя колонки</th><th>Тип</th><th></th></tr></thead>
          <tbody>
            {state.columnDrafts.map((draft, index) => (
              <tr key={index}>
                <td><input value={draft.name} onChange={(event) => setDraft(index, { name: event.target.value })} /></td>
                <td>
                  <select value={draft.type} onChange={(event) => setDraft(index, { type: event.target.value as SourceColumnDraft["type"] })}>
                    {["string", "number", "date", "boolean", "email", "phone"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                </td>
                <td><button className="dp-button secondary" type="button" onClick={() => removeDraft(index)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={addDraft}>Добавить колонку</button>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" onClick={props.onBack}>Назад</button>
        <button className="dp-button" type="button" disabled={props.busy} onClick={props.onSave}>Сохранить и продолжить</button>
      </div>
    </div>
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
  const catalog = useModelCatalog();
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const validation = validateMapping(state.rows, state.attributes);
  const targetOptions = [
    { value: EXTERNAL_ID_TARGET, label: EXTERNAL_ID_LABEL },
    ...state.attributes.map((attribute) => ({ value: attribute.name, label: modelAttributeLabel(state.attributes, attribute.name) })),
  ];
  const sampleValues = state.parsed !== undefined && state.parsed.rows[0] !== undefined
    ? rowValues(state.parsed.columns, state.parsed.rows[0])
    : {};

  const canActivate = validation.errors.length === 0 && (validation.warnings.length === 0 || confirmWarnings);

  return (
    <div>
      <p className="dp-field-hint">Свяжите колонки источника с атрибутами модели «{catalog.typeLabel(state.targetType)}». Выберите одну колонку как «Внешний ID».</p>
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

      {state.connectionType === "csv-file" ? (
        <DryRun state={state} />
      ) : (
        <p className="dp-field-hint dp-mt-s">
          Проверка на данных доступна на шаге загрузки: система покажет, как активный маппинг
          превращает первые строки источника, не создавая записей.
        </p>
      )}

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
    <div className="dp-mt-s">
      <div className="dp-actions dp-mt-0">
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
                  <td>{record.fieldErrors.length > 0 ? record.fieldErrors.map((fieldError) => `${fieldError.field}: ${fieldError.message}`).join("; ") : Object.entries(record.payload).map(([key, value]) => `${modelAttributeLabel(state.attributes, key)}=${String(value)}`).join(", ")}</td>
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

function ConnectorDryRun(props: Readonly<{
  sourceSystemId: string;
  sourceObjectId: string;
  attributes: readonly ModelAttribute[];
}>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rows, setRows] = useState<readonly ConnectorPreviewRow[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  async function run() {
    if (props.sourceSystemId === "" || props.sourceObjectId === "") return;
    setError("");
    setBusy(true);
    try {
      const result = await invoke<ConnectorPreview>("previewConnectorSourceObject", mutationContextWithKey(crypto.randomUUID()), {
        params: { sourceSystemId: props.sourceSystemId, sourceObjectId: props.sourceObjectId },
        body: { maxRows: 15, reason: "предварительная проверка сопоставления (dry-run)" },
      });
      setRows(result.items);
      setTruncated(result.truncated);
      setCheckedAt(new Date());
    } catch (exception) {
      setError(messageOf(exception));
    } finally {
      setBusy(false);
    }
  }

  const ready = rows.filter((row) => row.status === "ready").length;
  const rejected = rows.length - ready;
  return (
    <div className="dp-mt-s">
      <div className="dp-actions dp-mt-0">
        <button
          className="dp-button secondary"
          type="button"
          disabled={busy || props.sourceObjectId === ""}
          onClick={() => void run()}
        >
          {busy ? "Проверка…" : "Проверить на данных (dry run)"}
        </button>
        {checkedAt === null ? null : (
          <span className="dp-meta">
            Принято: {ready} · Отклонено: {rejected}
            {truncated ? " · показаны не все строки" : ""} · записи не создаются
          </span>
        )}
      </div>
      {error === "" ? null : <div className="dp-error">{error}</div>}
      {checkedAt !== null && rows.length === 0 ? (
        <p className="dp-field-hint">Источник не вернул строк для проверки.</p>
      ) : null}
      {checkedAt !== null && rows.length > 0 ? (
        <div className="dp-table-scroll">
          <table className="dp-table">
            <thead><tr><th>Строка</th><th>Внешний ID</th><th>Итоговое значение</th><th>Статус</th></tr></thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td>{row.externalId ?? "—"}</td>
                  <td>
                    {row.error
                      ?? Object.entries(row.payload ?? {}).map(([key, value]) =>
                        `${modelAttributeLabel(props.attributes, key)}=${String(value)}`).join(", ")}
                  </td>
                  <td><Badge tone={row.status === "ready" ? "ok" : "danger"}>{row.status === "ready" ? "готово" : "отклонено"}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function LoadStep(props: Readonly<{ state: WizardState; busy: boolean; onRun: () => void; onDone: () => void }>) {
  const { state } = props;
  const connectorMode = state.connectionType !== "csv-file";
  const batchQuery = useApiQuery(
    () => state.batchId === "" ? Promise.resolve<IngestionBatch | null>(null) : invoke<IngestionBatch>("getIngestionBatch", readContext(), { params: { batchId: state.batchId } }),
    [state.batchId],
  );

  return (
    <div>
      <p className="dp-field-hint">
        {connectorMode
          ? "Сопоставление активировано. Загрузку выполняет коннектор: вручную сейчас или автоматически по расписанию."
          : "Сопоставление активировано. Запустите загрузку — записи пройдут обработку (поиск дублей и расчёт мастер-записей)."}
      </p>
      {connectorMode ? (
        state.connectorRunQueued ? (
          <>
            <div className="dp-golden-banner">
              <span className="dp-task-icon ok" aria-hidden="true">✓</span>
              <div>
                <b>Загрузка поставлена в очередь</b>
                <small>Прогон появится в истории источника; мастер-записи создаются после обработки.</small>
              </div>
            </div>
            <div className="dp-actions">
              <button className="dp-button" type="button" onClick={props.onDone}>Открыть источники</button>
            </div>
          </>
        ) : (
          <>
            <ConnectorDryRun
              sourceSystemId={state.sourceSystemId}
              sourceObjectId={state.sourceObjectId}
              attributes={state.attributes}
            />
            <div className="dp-actions">
              <button className="dp-button" type="button" disabled={props.busy} onClick={props.onRun}>Запустить загрузку сейчас</button>
              <span className="dp-meta">или дождитесь ближайшего прогона по расписанию.</span>
            </div>
          </>
        )
      ) : state.batchId === "" ? (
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

function isIdempotencyConflict(exception: unknown): boolean {
  if (exception !== null && typeof exception === "object" && "detail" in exception) {
    const detail = (exception as { detail?: string }).detail ?? "";
    return /idempotency/i.test(detail);
  }
  return false;
}
