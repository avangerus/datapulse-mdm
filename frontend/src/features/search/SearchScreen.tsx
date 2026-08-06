import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityPage, GoldenRecordSummary } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { useEntityPresentation, useModelCatalog } from "../../shared/model-presentation";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { EntityTypeSelect, LifecycleStateSelect } from "../../shared/ui/selectors";
import { formatDateTime, formatPercent } from "../../shared/format";

export type SearchScreenProps = Readonly<{ route: Route }>;

type Filters = Readonly<{
  entityType: string;
  q: string;
  lifecycleState: string;
  onlyLowQuality: boolean;
}>;

const DEFAULT_FILTERS: Filters = { entityType: "", q: "", lifecycleState: "", onlyLowQuality: false };
const ENTITY_TYPE_STORAGE_KEY = "datapulse.search.entityType";

function readSavedEntityType(): string {
  try {
    return window.sessionStorage.getItem(ENTITY_TYPE_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveEntityType(entityType: string): void {
  try {
    if (entityType === "") window.sessionStorage.removeItem(ENTITY_TYPE_STORAGE_KEY);
    else window.sessionStorage.setItem(ENTITY_TYPE_STORAGE_KEY, entityType);
  } catch {
    // Storage may be disabled by browser policy; the in-memory selection still works.
  }
}

function initialFilters(): Filters {
  return { ...DEFAULT_FILTERS, entityType: readSavedEntityType() };
}

// The value of one declared list column for a row, taken from the S1 allowlist projection.
function summaryValue(item: GoldenRecordSummary, attribute: string): string {
  const entry = item.summaryValues?.find((value) => value.attribute === attribute);
  return entry?.value ?? "—";
}

// Master-records list, fully driven by the published model (S1 presentation contract): the header,
// search hint, empty state and business columns all come from the model — the first column is the
// title attribute, the business columns are the declared list attributes in their declared order,
// their cell values come from the server-side allowlist projection (summaryValues). System columns
// (sources, quality, status, updated) stay system-owned. Entity UUIDs live in «Технические сведения».
export function SearchScreen(_props: SearchScreenProps) {
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [applied, setApplied] = useState<Filters>(initialFilters);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly GoldenRecordSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const presentation = useEntityPresentation(applied.entityType);
  const catalog = useModelCatalog();

  // A model may be withdrawn between visits. Clear a stale session value before it can turn into
  // an opaque 404, while keeping the normal reload path on the user's last valid working context.
  useEffect(() => {
    if (!catalog.ready || filters.entityType === "") return;
    const stillAvailable = catalog.items.some(
      (model) => model.modelId === filters.entityType || model.entityType === filters.entityType,
    );
    if (stillAvailable) return;
    saveEntityType("");
    setFilters((prev) => ({ ...prev, entityType: "" }));
    setApplied((prev) => ({ ...prev, entityType: "" }));
    setPageToken(undefined);
  }, [catalog.ready, catalog.items, filters.entityType]);

  const { state } = useApiQuery(() => {
    if (applied.entityType === "") return Promise.resolve<EntityPage>({ items: [] });
    const query: QueryParams = {
      pageSize: 50,
      ...(applied.q !== "" ? { q: applied.q } : {}),
      ...(applied.lifecycleState !== "" ? { lifecycleState: applied.lifecycleState } : {}),
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<EntityPage>("listEntities", readContext(), {
      params: { entityType: applied.entityType },
      query,
    });
  }, [applied, pageToken]);

  // Append exactly once per delivered page. `pageToken` was a dependency here, so pressing "load
  // more" re-ran the effect with the PREVIOUS state and appended the previous page a second time;
  // by the fourth press 44% of the visible rows were duplicates of rows already on screen — on the
  // very screen a steward uses to look for duplicates. The effect now keys on the delivered state
  // alone, and the token it was fetched for is remembered so a repeat cannot append twice.
  // The key must identify the QUERY, not just the page: keying on the token alone would make a new
  // type or a new filter (which both reset the token) look like a page already applied, and the
  // list would render nothing at all.
  const appendedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (state.kind !== "ready") return;
    const key = `${applied.entityType}|${applied.q}|${applied.lifecycleState}|${pageToken ?? ""}`;
    if (appendedRef.current === key) return;
    appendedRef.current = key;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
  }, [state]);

  function setEntityType(value: string) {
    saveEntityType(value);
    setFilters((prev) => ({ ...prev, entityType: value }));
    setApplied((prev) => ({ ...prev, entityType: value }));
    setPageToken(undefined);
  }

  function handleSearch() {
    setApplied(filters);
    setPageToken(undefined);
  }

  function handleMore() {
    if (nextPageToken !== undefined) setPageToken(nextPageToken);
  }

  const visible = applied.onlyLowQuality ? items.filter((item) => item.qualityScore < 1) : items;

  const plural = applied.entityType === "" ? "Мастер-данные" : presentation.plural;
  const searchHint =
    presentation.searchAttributeLabels.length === 0
      ? "Поиск"
      : `Поиск (${presentation.searchAttributeLabels.join(", ").toLowerCase()})`;

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">
            {presentation.domainLabel === undefined ? "Эталонные записи" : presentation.domainLabel}
          </div>
          <h1>{plural}</h1>
          <p>
            Единые проверенные записи с происхождением каждого значения. Найдите запись и откройте её
            карточку.
          </p>
        </div>
      </div>

      <Panel>
        <div className="dp-filters">
          <Field label="Тип объекта">
            <EntityTypeSelect value={filters.entityType} onChange={setEntityType} />
          </Field>
          <Field label={searchHint}>
            <input
              value={filters.q}
              onChange={(event) => setFilters({ ...filters, q: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") handleSearch();
              }}
            />
          </Field>
          <Field label="Статус">
            <LifecycleStateSelect
              value={filters.lifecycleState}
              onChange={(value) => setFilters({ ...filters, lifecycleState: value })}
            />
          </Field>
          <Field label="Качество">
            <select
              value={filters.onlyLowQuality ? "low" : "any"}
              onChange={(event) => setFilters({ ...filters, onlyLowQuality: event.target.value === "low" })}
            >
              <option value="any">Любое</option>
              <option value="low">Есть замечания</option>
            </select>
          </Field>
          <button className="dp-button" type="button" onClick={handleSearch}>
            Найти
          </button>
        </div>

        <QueryView state={state}>
          {() =>
            visible.length === 0 ? (
              <EmptyState
                title="Записи не найдены"
                message="По заданным условиям мастер-записей нет."
                hint="Измените условия поиска или выберите другой тип объекта."
              />
            ) : (
              <>
                <div className="dp-table-scroll">
                  <table className="dp-table">
                    <thead>
                      <tr>
                        <th>{presentation.titleLabel}</th>
                        {presentation.listColumns.map((column) => (
                          <th key={column.attribute}>{column.label}</th>
                        ))}
                        <th>Источники</th>
                        <th>Качество</th>
                        <th>Статус</th>
                        <th>Обновлено</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((item) => (
                        <tr
                          key={item.entityId}
                          className="clickable"
                          onClick={() => navigate(`/entities/${item.entityType}/${item.entityId}`)}
                        >
                          <td>
                            <b>{item.displayName ?? "Без названия"}</b>
                          </td>
                          {presentation.listColumns.map((column) => (
                            <td key={column.attribute}>{summaryValue(item, column.attribute)}</td>
                          ))}
                          <td>{item.sourceSystems ?? "—"}</td>
                          <td>
                            <Badge tone={item.qualityScore < 1 ? "warn" : "ok"}>{formatPercent(item.qualityScore)}</Badge>
                          </td>
                          <td>
                            <Badge tone={statusTone(item.lifecycleState)}>
                              {label("lifecycleState", item.lifecycleState)}
                            </Badge>
                          </td>
                          <td>{formatDateTime(item.updatedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <TechnicalDetails
                  title="Технические сведения (ID записей)"
                  entries={visible.map((item) => ({
                    label: item.displayName ?? "Без названия",
                    value: item.entityId,
                  }))}
                />
                {nextPageToken === undefined ? null : (
                  <div className="dp-actions">
                    <button className="dp-button secondary" type="button" onClick={handleMore}>
                      Показать ещё
                    </button>
                  </div>
                )}
              </>
            )
          }
        </QueryView>
      </Panel>
    </div>
  );
}
