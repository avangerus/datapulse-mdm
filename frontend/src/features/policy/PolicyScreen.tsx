import { useEffect, useState } from "react";
import type { Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { canManagePolicies, canPublishPolicies, mutationContextWithKey, readContext } from "../../platform/session";
import type {
  AcceptedCommand,
  MasteringPolicy,
  MasteringPolicyPage,
  ModelPage,
  PolicyDiff,
  SourceObjectPage,
  SourceSystemPage,
} from "../../shared/api-types";
import { useApiQuery, type QueryState } from "../../shared/use-api";
import { Badge, EmptyState, Field, Panel, QueryView } from "../../shared/ui/primitives";

export type PolicyScreenProps = Readonly<{ route: Route }>;

type DraftAttribute = Readonly<{
  name: string;
  type: string;
  required: boolean;
  semanticTags: readonly string[];
  label: string;
  linkTarget?: string;
  linkRole?: string;
  archivePolicy?: string;
}>;

type SuggestModel = Readonly<{
  apiVersion: string;
  domain: string;
  entityType: string;
  version: number;
  attributes: readonly DraftAttribute[];
  matching: Readonly<{ blockingKeys: readonly (readonly string[])[]; features: readonly unknown[]; decision: Readonly<{ autoMatchAt: number; reviewAt: number; conflictFeatures?: readonly string[] }>; disabled?: boolean }>;
  survivorship: Readonly<Record<string, unknown>>;
  quality: readonly unknown[];
  approvalPolicies: Readonly<Record<string, unknown>>;
  lifecycle: Readonly<Record<string, unknown>>;
}>;

const CLASS_OPTIONS = ["text", "number", "date", "flag", "link"] as const;
const TAG_OPTIONS = ["inn", "email", "phone", "legal-name", "person-name"] as const;
const TEMPLATE_STORAGE_KEY = "datapulse.referenceTemplate";

function labelOf(attribute: DraftAttribute): string {
  const label = attribute.label ?? "";
  return label.trim() === "" ? attribute.name : label.trim();
}

export function PolicyScreen(_props: PolicyScreenProps) {
  const [selectedModel, setSelectedModel] = useState("");
  const models = useApiQuery(() => invoke<ModelPage>("listModels", readContext(), {}), []);
  const publishedModels = models.state.kind === "ready"
    ? models.state.data.items.filter((model) => model.status === "published")
    : [];
  const selected = publishedModels.find((model) => model.modelId === selectedModel) ?? undefined;
  const policies = useApiQuery(
    () => selected === undefined
      ? Promise.resolve<MasteringPolicyPage>({ items: [] })
      : invoke<MasteringPolicyPage>("listMasteringPolicies", readContext(), {
          query: { domain: selected.domain ?? "", entityType: selected.entityType ?? selected.modelId },
        }),
    [selected?.modelId, selected?.domain, selected?.entityType],
  );

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Настройка данных</div>
          <h1>Политика домена</h1>
          <p>
            Версии политики: модель, источники, пороги и правила публикации как одна
            композиция. Каждое решение конвейера ссылается на версию политики.
          </p>
        </div>
        <ConstructorButton selectedModel={selected} />
      </div>

      <Panel title="Модели">
        <QueryView state={models.state}>
          {(page) => page.items.length === 0 ? (
            <EmptyState title="Моделей пока нет" message="Опубликуйте модель или соберите её из профиля источника." />
          ) : (
            <Field label="Модель">
              <select value={selectedModel} onChange={(event) => setSelectedModel(event.target.value)}>
                <option value="">— выберите модель —</option>
                {page.items.map((model) => (
                  <option key={model.modelId} value={model.modelId}>{model.modelId} ({model.status})</option>
                ))}
              </select>
            </Field>
          )}
        </QueryView>
      </Panel>

      {selected === undefined ? null : (
        <PolicyHistory modelId={selected.modelId} domain={selected.domain ?? ""} entityType={selected.entityType ?? selected.modelId} policies={policies} reload={policies.reload} />
      )}
    </div>
  );
}

function ConstructorButton(props: Readonly<{ selectedModel: { modelId: string; domain?: string; entityType?: string } | undefined }>) {
  // Template hand-off from the References screen auto-opens the constructor so the
  // codelist/classifier draft is visible immediately after navigation.
  const [open, setOpen] = useState(() => window.sessionStorage.getItem(TEMPLATE_STORAGE_KEY) !== null);
  return (
    <div>
      <button className="dp-button" type="button" onClick={() => setOpen(!open)}>
        {open ? "Скрыть конструктор" : "Создать домен из профиля"}
      </button>
      {open ? <Constructor selectedModel={props.selectedModel} /> : null}
    </div>
  );
}

function PolicyHistory(props: Readonly<{
  modelId: string;
  domain: string;
  entityType: string;
  policies: { state: QueryState<MasteringPolicyPage> };
  reload: () => void;
}>) {
  const [left, setLeft] = useState("");
  const [right, setRight] = useState("");
  const [axis, setAxis] = useState("");
  const [expert, setExpert] = useState(false);
  const [publishError, setPublishError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyPublish, setBusyPublish] = useState("");
  const [busyReapply, setBusyReapply] = useState("");
  const diff = useApiQuery(
    () => left === "" || right === "" || left === right
      ? Promise.resolve<PolicyDiff>({ changes: [] })
      : invoke<PolicyDiff>("diffMasteringPolicies", readContext(), { params: { policyId: left }, query: { otherId: right } }),
    [left, right],
  );
  const items = props.policies.state.kind === "ready" ? props.policies.state.data.items : [];
  const latestPublished = items.find((policy) => policy.status === "published");
  const filteredChanges = (diff.state.kind === "ready" ? diff.state.data.changes : []).filter((change) => {
    if (axis === "") return true;
    const prefix = { model: "/model", mapping: "/mapping", thresholds: "/thresholds", publication: "/publication" }[axis];
    return prefix === undefined || change.startsWith(prefix);
  });

  async function publishNow(policy: MasteringPolicy) {
    setPublishError("");
    setBusyPublish(policy.id);
    try {
      await invoke<AcceptedCommand>("publishMasteringPolicy", mutationContextWithKey(crypto.randomUUID()), {
        params: { policyId: policy.id },
        body: { reason: "публикация версии политики стюардом" },
      });
      props.reload();
    } catch (exception) {
      setPublishError(messageOf(exception));
    } finally {
      setBusyPublish("");
    }
  }

  async function reapplyNow(policy: MasteringPolicy) {
    setPublishError("");
    setNotice("");
    setBusyReapply(policy.id);
    try {
      await invoke<AcceptedCommand>("reapplyMasteringPolicy", mutationContextWithKey(crypto.randomUUID()), {
        params: { policyId: policy.id },
        body: { reason: `переприменить политику: версия ${policy.version}` },
      });
      setNotice(`Запрошен пересмотр по версии политики ${policy.version} — создан черновик новой версии.`);
      props.reload();
    } catch (exception) {
      setPublishError(messageOf(exception));
    } finally {
      setBusyReapply("");
    }
  }

  return (
    <Panel title={`Политики домена ${props.domain}/${props.entityType}`}>
      {publishError === "" ? null : <div className="dp-error">{publishError}</div>}
      {notice === "" ? null : <div className="dp-golden-banner"><b>{notice}</b></div>}
      <QueryView state={props.policies.state}>
        {(page) => page.items.length === 0 ? (
          <EmptyState title="Версий политики нет" message="Создайте политику из конструктора или через API." />
        ) : (
          <>
            <div className="dp-table-scroll">
              <table className="dp-table">
                <thead>
                  <tr><th>Версия</th><th>Статус</th><th>Причина</th><th>Автор</th><th>Утвердил</th><th>Создано</th>{canPublishPolicies() || canManagePolicies() ? <th /> : null}</tr>
                </thead>
                <tbody>
                  {page.items.map((policy) => (
                    <tr key={policy.id}>
                      <td>{policy.version}</td>
                      <td><Badge tone={policy.status === "published" ? "ok" : "info"}>{policy.status === "published" ? "опубликована" : "черновик"}</Badge></td>
                      <td>{policy.reason}</td>
                      <td>{policy.createdBy}</td>
                      <td>{policy.approvedBy ?? "—"}</td>
                      <td>{new Date(policy.createdAt).toLocaleString("ru-RU")}</td>
                      {canPublishPolicies() || canManagePolicies() ? (
                        <td>
                          <div className="dp-row">
                            {policy.status === "draft" && canPublishPolicies() ? (
                              <button className="dp-button secondary" type="button" disabled={busyPublish === policy.id} onClick={() => void publishNow(policy)}>
                                {busyPublish === policy.id ? "Публикация…" : "Опубликовать"}
                              </button>
                            ) : null}
                            {policy.status === "published" && canManagePolicies() ? (
                              <button className="dp-button secondary" type="button" disabled={busyReapply === policy.id} onClick={() => void reapplyNow(policy)}>
                                {busyReapply === policy.id ? "Запрос…" : "Переприменить"}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {latestPublished === undefined ? null : <ComponentMap policy={latestPublished} />}
          </>
        )}
      </QueryView>
      <div className="dp-filters">
        <Field label="Версия A">
          <select value={left} onChange={(event) => setLeft(event.target.value)}>
            <option value="">—</option>
            {(props.policies.state.kind === "ready" ? props.policies.state.data.items : []).map((policy) => (
              <option key={policy.id} value={policy.id}>v{policy.version}</option>
            ))}
          </select>
        </Field>
        <Field label="Версия B">
          <select value={right} onChange={(event) => setRight(event.target.value)}>
            <option value="">—</option>
            {(props.policies.state.kind === "ready" ? props.policies.state.data.items : []).map((policy) => (
              <option key={policy.id} value={policy.id}>v{policy.version}</option>
            ))}
          </select>
        </Field>
        <Field label="Ось сравнения">
          <select value={axis} onChange={(event) => setAxis(event.target.value)}>
            <option value="">Все компоненты</option>
            <option value="model">Модель</option>
            <option value="mapping">Маппинги</option>
            <option value="thresholds">Пороги</option>
            <option value="publication">Публикация</option>
          </select>
        </Field>
        <label className="dp-row dp-mt-s">
          <input type="checkbox" checked={expert} onChange={(event) => setExpert(event.target.checked)} />
          Экспертный режим
        </label>
      </div>
      {left !== "" && right !== "" && left !== right ? (
        <>
          <QueryView state={diff.state}>
            {(result) => result.changes.length === 0 ? (
              <p className="dp-field-hint">Версии совпадают по компонентам.</p>
            ) : (
              <ul>{filteredChanges.map((change) => <li key={change}>{change}</li>)}</ul>
            )}
          </QueryView>
          {expert ? <ExpertDiff leftId={left} rightId={right} /> : null}
        </>
      ) : null}
    </Panel>
  );
}

const AXIS_LABELS: Readonly<Record<string, string>> = {
  model: "Модель",
  mapping: "Маппинги",
  thresholds: "Пороги",
  publication: "Публикация",
  sources: "Источники",
};

function ComponentMap(props: Readonly<{ policy: MasteringPolicy }>) {
  const componentVersions = (props.policy.componentVersions ?? {}) as Readonly<Record<string, unknown>>;
  return (
    <div className="dp-meta dp-mt-s">
      <span>Компоненты версии {props.policy.version}:</span>{" "}
      {Object.entries(componentVersions).map(([axis, value]) => (
        <span key={axis}>
          <b>{AXIS_LABELS[axis] ?? axis}</b>: {JSON.stringify(value)};{" "}
        </span>
      ))}
    </div>
  );
}

function ExpertDiff(props: Readonly<{ leftId: string; rightId: string }>) {
  const left = useApiQuery(
    () => invoke<MasteringPolicy>("getMasteringPolicy", readContext(), { params: { policyId: props.leftId } }),
    [props.leftId],
  );
  const right = useApiQuery(
    () => invoke<MasteringPolicy>("getMasteringPolicy", readContext(), { params: { policyId: props.rightId } }),
    [props.rightId],
  );
  return (
    <Panel title="Экспертный режим — сырой контракт">
      <div className="dp-grid-2">
        <QueryView state={left.state}>
          {(policy) => <pre className="dp-pre">{JSON.stringify(policy.componentVersions, null, 2)}</pre>}
        </QueryView>
        <QueryView state={right.state}>
          {(policy) => <pre className="dp-pre">{JSON.stringify(policy.componentVersions, null, 2)}</pre>}
        </QueryView>
      </div>
    </Panel>
  );
}

function Constructor(props: Readonly<{ selectedModel: { modelId: string; domain?: string; entityType?: string } | undefined }>) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [sourceSystemId, setSourceSystemId] = useState("");
  const [sourceObjectId, setSourceObjectId] = useState("");
  const [draft, setDraft] = useState<SuggestModel | null>(null);
  const [modelId, setModelId] = useState("");
  const [attributes, setAttributes] = useState<readonly DraftAttribute[]>([]);
  const [keyColumn, setKeyColumn] = useState("");
  const [autoMatchAt, setAutoMatchAt] = useState(100);
  const [reviewAt, setReviewAt] = useState(65);
  const [mappingVersionId, setMappingVersionId] = useState("");
  const [policyDraftId, setPolicyDraftId] = useState("");
  const [previewRows, setPreviewRows] = useState<readonly unknown[]>([]);

  function applyTemplate(raw: unknown) {
    const parsed = raw as Readonly<{
      domain?: string;
      entityType?: string;
      attributes?: readonly Readonly<{
        name: string;
        type: string;
        required?: boolean;
        label?: string;
        semanticTags?: readonly string[];
        linkTarget?: string;
        linkRole?: string;
        archivePolicy?: string;
      }>[];
      matching?: Readonly<{
        blockingKeys?: readonly (readonly string[])[];
        features?: readonly unknown[];
        decision?: Readonly<{ autoMatchAt?: number; reviewAt?: number; conflictFeatures?: readonly string[] }>;
        disabled?: boolean;
      }>;
      survivorship?: Readonly<Record<string, unknown>>;
      quality?: readonly unknown[];
      approvalPolicies?: Readonly<Record<string, unknown>>;
      lifecycle?: Readonly<Record<string, unknown>>;
    }>;
    const mapped = (parsed.attributes ?? []).map((attribute) => ({
      name: attribute.name,
      type: attribute.type,
      required: attribute.required ?? false,
      semanticTags: attribute.semanticTags ?? [],
      label: attribute.label ?? "",
      ...(attribute.linkTarget === undefined ? {} : { linkTarget: attribute.linkTarget }),
      ...(attribute.linkRole === undefined ? {} : { linkRole: attribute.linkRole }),
      ...(attribute.archivePolicy === undefined ? {} : { archivePolicy: attribute.archivePolicy }),
    }));
    setDraft({
      apiVersion: "datapulse.io/v2",
      domain: parsed.domain ?? "reference",
      entityType: parsed.entityType ?? "",
      version: 1,
      attributes: mapped,
      matching: {
        blockingKeys: parsed.matching?.blockingKeys ?? [],
        features: parsed.matching?.features ?? [],
        decision: {
          autoMatchAt: parsed.matching?.decision?.autoMatchAt ?? 100,
          reviewAt: parsed.matching?.decision?.reviewAt ?? 65,
          conflictFeatures: parsed.matching?.decision?.conflictFeatures ?? [],
        },
        ...(parsed.matching?.disabled === true ? { disabled: true } : {}),
      },
      survivorship: parsed.survivorship ?? {},
      quality: parsed.quality ?? [],
      approvalPolicies: parsed.approvalPolicies ?? {},
      lifecycle: parsed.lifecycle ?? {},
    });
    setModelId(parsed.entityType ?? "");
    setAttributes(mapped);
    setKeyColumn("");
    setAutoMatchAt(parsed.matching?.decision?.autoMatchAt ?? 100);
    setReviewAt(parsed.matching?.decision?.reviewAt ?? 65);
    setNotice("Шаблон справочника загружен в конструктор. Поправьте подписи и опубликуйте модель.");
  }

  useEffect(() => {
    const raw = window.sessionStorage.getItem(TEMPLATE_STORAGE_KEY);
    if (raw === null) return;
    window.sessionStorage.removeItem(TEMPLATE_STORAGE_KEY);
    try {
      applyTemplate(JSON.parse(raw));
    } catch {
      setError("Шаблон справочника повреждён; начните из профиля.");
    }
    // Template loading is an explicit one-shot navigation handoff from the References screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sources = useApiQuery(() => invoke<SourceSystemPage>("listSourceSystems", readContext(), {}), []);
  const objects = useApiQuery(
    () => sourceSystemId === "" ? Promise.resolve<SourceObjectPage>({ items: [] })
      : invoke<SourceObjectPage>("listSourceObjects", readContext(), { params: { sourceSystemId } }),
    [sourceSystemId],
  );

  async function suggest() {
    setError("");
    setBusy(true);
    setNotice("");
    try {
      const suggested = await invoke<SuggestModel>("suggestConnectorModel", mutationContextWithKey(crypto.randomUUID()), {
        params: { sourceSystemId, sourceObjectId },
        body: { reason: "конструктор: предложить модель из профиля" },
      });
      const key = (suggested.matching.blockingKeys[0]?.[0]) ?? suggested.attributes[0]?.name ?? "";
      setDraft(suggested);
      setModelId(suggested.entityType);
      setAttributes(suggested.attributes.map((attribute) => ({
        ...attribute,
        semanticTags: attribute.semanticTags ?? [],
        label: attribute.label ?? "",
      })));
      setKeyColumn(key);
      setAutoMatchAt(Number(suggested.matching.decision.autoMatchAt) || 100);
      setReviewAt(Number(suggested.matching.decision.reviewAt) || 65);
    } catch (exception) {
      setError(messageOf(exception));
    } finally {
      setBusy(false);
    }
  }

  function patchAttribute(index: number, values: Partial<DraftAttribute>) {
    setAttributes((current) => current.map((attribute, i) => i === index ? { ...attribute, ...values } : attribute));
  }

  function toggleTag(index: number, tag: string) {
    const attribute = attributes[index];
    if (attribute === undefined) return;
    patchAttribute(index, {
      semanticTags: attribute.semanticTags.includes(tag)
        ? attribute.semanticTags.filter((item) => item !== tag)
        : [...attribute.semanticTags, tag],
    });
  }

  async function publishAndCheck() {
    setError("");
    setBusy(true);
    setNotice("");
    if (draft === null) {
      setError("Сначала предложите модель из профиля.");
      setBusy(false);
      return;
    }
    try {
      const definition = {
        ...draft,
        version: 1,
        attributes: attributes.map((attribute) => ({
          name: attribute.name,
          type: attribute.type,
          required: attribute.required && attribute.name !== keyColumn,
          classification: "internal",
          ...(attribute.semanticTags.length > 0 ? { semanticTags: attribute.semanticTags } : {}),
          ...(attribute.label !== undefined && attribute.label.trim() !== "" ? { label: attribute.label.trim() } : {}),
          ...(attribute.linkTarget === undefined ? {} : { linkTarget: attribute.linkTarget }),
          ...(attribute.linkRole === undefined ? {} : { linkRole: attribute.linkRole }),
          ...(attribute.archivePolicy === undefined ? {} : { archivePolicy: attribute.archivePolicy }),
        })),
        matching: {
          ...draft.matching,
          blockingKeys: draft.matching.disabled === true ? [] : (keyColumn === "" ? [] : [[keyColumn]]),
          decision: { autoMatchAt, reviewAt, conflictFeatures: draft.matching.decision.conflictFeatures ?? [] },
        },
      };
      await invoke<AcceptedCommand>("createModel", mutationContextWithKey(crypto.randomUUID()), {
        body: { modelId, definition },
      });
      await invoke<AcceptedCommand>("publishModel", mutationContextWithKey(crypto.randomUUID()), {
        params: { modelId },
        body: { baseVersion: 1, reason: "конструктор: публикация модели" },
      });
      if (sourceObjectId === "") {
        setNotice(`Модель «${modelId}» опубликована из шаблона справочника. Черновик политики можно создать ниже.`);
        setBusy(false);
        return;
      }
      const suggestions = await invoke<{ items: readonly { sourceColumn: string; targetAttribute: string; transform: string }[] }>(
        "suggestMapping",
        readContext(),
        { query: { sourceObjectId, targetEntityType: modelId } },
      );
      const mappings = (suggestions.items ?? [])
        .filter((item) => item.targetAttribute !== null && item.targetAttribute !== "")
        .map((item) => ({ sourceColumn: item.sourceColumn, targetAttribute: item.targetAttribute, transform: "trim" }));
      const saved = await invoke<AcceptedCommand>("saveMapping", mutationContextWithKey(crypto.randomUUID()), {
        body: { sourceObjectId, targetEntityType: modelId, mappings, reason: "конструктор: маппинг из профиля" },
      });
      await invoke<AcceptedCommand>("activateMapping", mutationContextWithKey(crypto.randomUUID()), {
        params: { mappingVersionId: saved.commandId },
        body: { reason: "конструктор: активация маппинга" },
      });
      setMappingVersionId(saved.commandId);
      const preview = await invoke<{ items: readonly unknown[] }>("previewConnectorSourceObject", mutationContextWithKey(crypto.randomUUID()), {
        params: { sourceSystemId, sourceObjectId },
        body: { maxRows: 10, reason: "конструктор: dry-run на живых данных" },
      });
      setPreviewRows(preview.items ?? []);
      setNotice(`Модель «${modelId}» опубликована, маппинг активирован, dry-run показал ${(preview.items ?? []).length} строк.`);
    } catch (exception) {
      setError(messageOf(exception));
    } finally {
      setBusy(false);
    }
  }

  async function createPolicyDraft() {
    setError("");
    setBusy(true);
    try {
      const created = await invoke<AcceptedCommand>("createMasteringPolicyDraft", mutationContextWithKey(crypto.randomUUID()), {
        body: {
          domain: draft?.domain ?? "suggested",
          entityType: modelId,
          componentVersions: {
            model: { modelId, version: 1 },
            mapping: sourceObjectId === "" ? {} : { sourceObjectId, mappingVersionId },
            thresholds: { autoMatchAt, reviewAt },
            publication: { publishedFields: attributes.filter((attribute) => !attribute.required).map((attribute) => attribute.name) },
          },
          reason: "конструктор: версия политики домена",
        },
      });
      setPolicyDraftId(created.commandId);
      setNotice("Черновик политики создан. Опубликует его независимый стюард из списка версий.");
    } catch (exception) {
      setError(messageOf(exception));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Конструктор домена">
      {error === "" ? null : <div className="dp-error">{error}</div>}
      {notice === "" ? null : <div className="dp-golden-banner"><b>{notice}</b></div>}
      <div className="dp-filters">
        <Field label="Источник">
          <QueryView state={sources.state}>
            {(page) => (
              <select value={sourceSystemId} onChange={(event) => { setSourceSystemId(event.target.value); setSourceObjectId(""); }}>
                <option value="">— источник —</option>
                {page.items.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
              </select>
            )}
          </QueryView>
        </Field>
        <Field label="Объект с профилем">
          <QueryView state={objects.state}>
            {(page) => (
              <select value={sourceObjectId} onChange={(event) => setSourceObjectId(event.target.value)}>
                <option value="">— объект —</option>
                {page.items.map((object) => <option key={object.id} value={object.id}>{object.name}</option>)}
              </select>
            )}
          </QueryView>
        </Field>
      </div>
      <div className="dp-actions">
        <button className="dp-button secondary" type="button" disabled={busy || sourceObjectId === ""} onClick={() => void suggest()}>
          Предложить модель из профиля
        </button>
      </div>

      {draft === null ? null : (
        <>
          <Field label="ID модели">
            <input value={modelId} onChange={(event) => setModelId(event.target.value)} />
          </Field>
          <Field label="Ключевая колонка (внешний ID)">
            <select value={keyColumn} onChange={(event) => setKeyColumn(event.target.value)}>
              <option value="">— не выбрано —</option>
              {attributes.map((attribute) => <option key={attribute.name} value={attribute.name}>{labelOf(attribute)}</option>)}
            </select>
          </Field>
          <div className="dp-table-scroll">
            <table className="dp-table">
              <thead>
                <tr><th>Атрибут</th><th>Класс</th><th>Теги</th><th>Подпись</th><th>Обязателен</th></tr>
              </thead>
              <tbody>
                {attributes.map((attribute, index) => (
                  <tr key={attribute.name}>
                    <td>{attribute.name}</td>
                    <td>
                      <select value={attribute.type} onChange={(event) => patchAttribute(index, { type: event.target.value })}>
                        {CLASS_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
                      </select>
                    </td>
                    <td>
                      <div className="dp-row-wrap">
                        {TAG_OPTIONS.map((tag) => (
                          <label key={tag}><input type="checkbox" checked={attribute.semanticTags.includes(tag)} onChange={() => toggleTag(index, tag)} /> {tag}</label>
                        ))}
                      </div>
                    </td>
                    <td><input value={attribute.label} onChange={(event) => patchAttribute(index, { label: event.target.value })} /></td>
                    <td><input type="checkbox" checked={attribute.required} onChange={(event) => patchAttribute(index, { required: event.target.checked })} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="dp-filters">
            <Field label="Автосовпадение (порог)">
              <input type="number" min={0} max={200} value={autoMatchAt} onChange={(event) => setAutoMatchAt(Number(event.target.value))} />
            </Field>
            <Field label="На проверку (порог)">
              <input type="number" min={0} max={200} value={reviewAt} onChange={(event) => setReviewAt(Number(event.target.value))} />
            </Field>
          </div>
          <div className="dp-actions">
            <button className="dp-button" type="button" disabled={busy} onClick={() => void publishAndCheck()}>
              Опубликовать модель и проверить на данных
            </button>
            {previewRows.length === 0 ? null : (
              <span className="dp-meta">dry-run на живых данных: {previewRows.length} строк без записи</span>
            )}
          </div>
          {policyDraftId === "" && mappingVersionId !== "" ? (
            <div className="dp-actions">
              <button className="dp-button secondary" type="button" disabled={busy} onClick={() => void createPolicyDraft()}>
                Создать версию политики
              </button>
            </div>
          ) : null}
          {policyDraftId === "" ? null : (
            <p className="dp-field-hint">Черновик политики: версия появится в списке выше (публикует независимый стюард).</p>
          )}
        </>
      )}
    </Panel>
  );
}

function messageOf(exception: unknown): string {
  if (exception !== null && typeof exception === "object" && "detail" in exception) {
    const problem = exception as { detail?: string; title?: string };
    return problem.detail ?? problem.title ?? "Ошибка";
  }
  return exception instanceof Error ? exception.message : "Неизвестная ошибка";
}
