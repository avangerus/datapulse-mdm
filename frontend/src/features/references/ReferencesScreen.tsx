import { useMemo, useState, type ReactNode } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { canDecideChanges, canManagePolicies, readContext } from "../../platform/session";
import type { EntityPage, ModelPage, PublishedModel } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { Badge, EmptyState, Panel, QueryView, TechnicalDetails } from "../../shared/ui/primitives";

export type ReferencesScreenProps = Readonly<{ route: Route }>;

type RefAttribute = Readonly<{
  name: string;
  type: string;
  label?: string;
  linkTarget?: string;
  linkRole?: string;
  archivePolicy?: string;
}>;

type RefDefinition = Readonly<{
  entityType?: string;
  attributes?: readonly RefAttribute[];
  presentation?: Readonly<{
    domainLabel?: string;
    singularLabel?: string;
    pluralLabel?: string;
    titleAttribute?: string;
  }>;
  matching?: Readonly<{ disabled?: boolean }>;
}>;

type Template = Readonly<{ id: string; label: string; definition: unknown }>;

type Ambiguity = Readonly<{
  id: string;
  referencingEntityType: string;
  referencingMasterEntityId: string;
  attributeName: string;
  recordedMasterEntityId: string;
  survivorMasterEntityId: string;
  explanation: string;
  createdAt: string;
}>;

type RefRecord = Readonly<{
  entityId: string;
  displayName?: string;
  lifecycleState: string;
  summaryValues?: readonly Readonly<{ attribute: string; label: string; value?: string }>[];
}>;

const TEMPLATE_STORAGE_KEY = "datapulse.referenceTemplate";

function shortId(value: string): string {
  return value.length > 8 ? `${value.slice(0, 8)}…` : value;
}

function displayNameOf(record: RefRecord): string {
  return record.displayName ?? shortId(record.entityId);
}

export function ReferencesScreen(_props: ReferencesScreenProps) {
  const [selectedModelId, setSelectedModelId] = useState("");

  const models = useApiQuery(() => invoke<ModelPage>("listModels", readContext(), {}), []);
  const publishedModels = models.state.kind === "ready"
    ? models.state.data.items.filter((model) => model.status === "published")
    : [];

  const detail = useApiQuery<PublishedModel | null>(
    () => selectedModelId === ""
      ? Promise.resolve(null)
      : invoke<PublishedModel>("getModel", readContext(), { params: { modelId: selectedModelId } }),
    [selectedModelId],
  );
  const definition = detail.state.kind === "ready" && detail.state.data !== null
    ? detail.state.data.definition as unknown as RefDefinition
    : undefined;
  const entityType = definition?.entityType ?? selectedModelId;
  const isCodelist = definition?.matching?.disabled === true;
  const parentAttribute = definition?.attributes?.find((attribute) => attribute.linkRole === "parent")?.name;
  const linkAttributes = (definition?.attributes ?? []).filter((attribute) => attribute.type === "link");

  const records = useApiQuery<readonly RefRecord[]>(
    async () => {
      if (entityType === "") return [];
      const items: RefRecord[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 40; page += 1) {
        const pageData = await invoke<EntityPage>("listEntities", readContext(), {
          params: { entityType },
          query: { pageSize: 100, ...(pageToken === undefined ? {} : { pageToken }) },
        });
        items.push(...pageData.items);
        pageToken = pageData.nextPageToken;
        if (pageToken === undefined) break;
      }
      return items;
    },
    [entityType],
  );

  const templates = useApiQuery<readonly Template[]>(
    () => canManagePolicies()
      ? invoke<readonly Template[]>("listModelTemplates", readContext(), {})
      : Promise.resolve([]),
    [canManagePolicies()],
  );

  const ambiguities = useApiQuery<readonly Ambiguity[]>(
    () => canDecideChanges()
      ? invoke<readonly Ambiguity[]>("listReferenceAmbiguities", readContext(), {})
      : Promise.resolve([]),
    [canDecideChanges()],
  );

  const byId = useMemo(() => {
    const map = new Map<string, RefRecord>();
    if (records.state.kind === "ready") {
      for (const record of records.state.data) map.set(record.entityId, record);
    }
    return map;
  }, [records.state]);

  const parentOf = (record: RefRecord): string | undefined =>
    parentAttribute === undefined
      ? undefined
      : record.summaryValues?.find((value) => value.attribute === parentAttribute)?.value;

  const tree = useMemo(() => {
    if (parentAttribute === undefined || records.state.kind !== "ready") return undefined;
    const children = new Map<string, RefRecord[]>();
    const roots: RefRecord[] = [];
    for (const record of records.state.data) {
      const parent = parentOf(record);
      if (parent !== undefined && byId.has(parent)) {
        const siblings = children.get(parent) ?? [];
        siblings.push(record);
        children.set(parent, siblings);
      } else {
        roots.push(record);
      }
    }
    const renderNode = (record: RefRecord, depth: number): ReactNode => (
      <li key={record.entityId} style={{ marginLeft: depth * 18 }}>
        <span>{displayNameOf(record)}</span>
        {(children.get(record.entityId) ?? []).map((child) => renderNode(child, depth + 1))}
      </li>
    );
    return roots.map((root) => renderNode(root, 0));
  }, [parentAttribute, records.state, byId, parentOf]);

  function linkDisplay(attribute: RefAttribute, record: RefRecord): string {
    const value = record.summaryValues?.find((item) => item.attribute === attribute.name)?.value;
    if (value === undefined || value === "") return "—";
    if (attribute.linkTarget === entityType) {
      const target = byId.get(value);
      if (target !== undefined) return displayNameOf(target);
    }
    return "Связанная запись";
  }

  function startFromTemplate(template: Template) {
    window.sessionStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(template.definition));
    navigate("#/policy");
  }

  return (
    <Panel title="Справочники">
      <div className="dp-filters">
        <label className="dp-block">
          Справочник
          <select value={selectedModelId} onChange={(event) => setSelectedModelId(event.target.value)}>
            <option value="">— выберите справочник —</option>
            {publishedModels.map((model) => (
              <option key={model.modelId} value={model.modelId}>
                {model.presentation?.domainLabel ?? model.modelId}
              </option>
            ))}
          </select>
        </label>
        {isCodelist ? <Badge>Кодовый список · без матчинга</Badge> : null}
        {parentAttribute !== undefined ? <Badge>Иерархия</Badge> : null}
      </div>

      {selectedModelId === "" ? (
        <EmptyState title="Выберите справочник" message="Список справочников строится из опубликованных моделей." />
      ) : (
        <QueryView state={records.state}>
          {(data) => data.length === 0 ? (
            <EmptyState title="Записей нет" message="Добавьте записи через заявки на изменение." />
          ) : tree === undefined ? (
            <div className="dp-table-scroll">
              <table className="dp-table">
                <thead>
                  <tr>
                    <th>Запись</th>
                    {linkAttributes.map((attribute) => <th key={attribute.name}>{attribute.label ?? attribute.name}</th>)}
                    <th>Состояние</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map((record) => (
                    <tr key={record.entityId}>
                      <td>{displayNameOf(record)}</td>
                      {linkAttributes.map((attribute) => <td key={attribute.name}>{linkDisplay(attribute, record)}</td>)}
                      <td>{record.lifecycleState}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <ul className="dp-block">{tree}</ul>
          )}
        </QueryView>
      )}

      {canManagePolicies() ? (
        <Panel title="Шаблоны справочников">
          <QueryView state={templates.state}>
            {(items) => items.length === 0 ? (
              <EmptyState title="Шаблонов нет" message="Комплект поставки пока пуст." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <tbody>
                    {items.map((template) => (
                      <tr key={template.id}>
                        <td>{template.label}</td>
                        <td><button type="button" onClick={() => startFromTemplate(template)}>В конструктор</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </QueryView>
        </Panel>
      ) : null}

      {canDecideChanges() ? (
        <Panel title="Неоднозначные ссылки">
          <QueryView state={ambiguities.state}>
            {(items) => items.length === 0 ? (
              <EmptyState title="Очередь пуста" message="Неоднозначных ссылок после разделения записей нет." />
            ) : (
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Справочник</th>
                      <th>Атрибут</th>
                      <th>Объяснение</th>
                      <th>Технические сведения</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((ambiguity) => (
                      <tr key={ambiguity.id}>
                        <td>{ambiguity.referencingEntityType}</td>
                        <td>{ambiguity.attributeName}</td>
                        <td>{ambiguity.explanation}</td>
                        <td>
                          <TechnicalDetails entries={[
                            { label: "Запись", value: ambiguity.referencingMasterEntityId },
                            { label: "Цель", value: ambiguity.recordedMasterEntityId },
                            { label: "Выжившая", value: ambiguity.survivorMasterEntityId },
                          ]} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </QueryView>
        </Panel>
      ) : null}
    </Panel>
  );
}
