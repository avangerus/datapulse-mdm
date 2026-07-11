import { useLayoutEffect, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityPage, GoldenRecordSummary } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { EntityTypeSelect, LifecycleStateSelect } from "../../shared/ui/selectors";
import { formatDateTime, formatPercent } from "../../shared/format";

export type SearchScreenProps = Readonly<{ route: Route }>;

type Filters = Readonly<{
  entityType: string;
  q: string;
  externalId: string;
  sourceSystem: string;
  lifecycleState: string;
}>;

const DEFAULT_FILTERS: Filters = {
  entityType: "",
  q: "",
  externalId: "",
  sourceSystem: "",
  lifecycleState: "",
};

export function SearchScreen(_props: SearchScreenProps) {
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [applied, setApplied] = useState<Filters>(DEFAULT_FILTERS);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly GoldenRecordSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const { state } = useApiQuery(() => {
    if (applied.entityType === "") return Promise.resolve<EntityPage>({ items: [] });
    const query: QueryParams = {
      pageSize: 50,
      ...(applied.q !== "" ? { q: applied.q } : {}),
      ...(applied.externalId !== "" ? { externalId: applied.externalId } : {}),
      ...(applied.sourceSystem !== "" ? { sourceSystem: applied.sourceSystem } : {}),
      ...(applied.lifecycleState !== "" ? { lifecycleState: applied.lifecycleState } : {}),
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<EntityPage>("listEntities", readContext(), {
      params: { entityType: applied.entityType },
      query,
    });
  }, [applied, pageToken]);

  useLayoutEffect(() => {
    if (state.kind !== "ready") return;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
  }, [state, pageToken]);

  // Keep the applied entity type in sync with the auto-selected one so the first search
  // targets a real type without the user having to press "Найти" first.
  function setEntityType(value: string) {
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

  return (
    <div>
      <Panel title="Мастер-записи">
        <p className="dp-caption">
          Мастер-запись — объединённое доверенное представление сущности из разных систем-источников.
        </p>
        <div className="dp-filters">
          <Field label="Тип сущности">
            <EntityTypeSelect value={filters.entityType} onChange={setEntityType} />
          </Field>
          <Field label="Поиск по названию">
            <input value={filters.q} onChange={(event) => setFilters({ ...filters, q: event.target.value })} />
          </Field>
          <Field label="Внешний ID">
            <input
              value={filters.externalId}
              placeholder="SUP-1001"
              onChange={(event) => setFilters({ ...filters, externalId: event.target.value })}
            />
          </Field>
          <Field label="Система-источник">
            <input
              value={filters.sourceSystem}
              placeholder="crm"
              onChange={(event) => setFilters({ ...filters, sourceSystem: event.target.value })}
            />
          </Field>
          <Field label="Состояние">
            <LifecycleStateSelect
              value={filters.lifecycleState}
              onChange={(value) => setFilters({ ...filters, lifecycleState: value })}
            />
          </Field>
          <button className="dp-button" type="button" onClick={handleSearch}>
            Найти
          </button>
        </div>
        <QueryView state={state}>
          {() =>
            items.length === 0 ? (
              <EmptyState
                title="Мастер-записей нет"
                message="Пока нет мастер-записей выбранного типа по заданным условиям."
                hint="Загрузите данные из источника — записи появятся после обработки конвейером."
                actionHref="#/ingestion"
                actionLabel="Загрузить данные"
              />
            ) : (
              <>
                <div className="dp-table-scroll">
                  <table className="dp-table">
                    <thead>
                      <tr>
                        <th>Название</th>
                        <th>Состояние</th>
                        <th>Качество</th>
                        <th>Версия</th>
                        <th>Обновлено</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => (
                        <tr
                          key={item.entityId}
                          className="clickable"
                          onClick={() => navigate(`/entities/${item.entityType}/${item.entityId}`)}
                        >
                          <td>{item.displayName ?? "Без названия"}</td>
                          <td>
                            <Badge tone={statusTone(item.lifecycleState)}>
                              {label("lifecycleState", item.lifecycleState)}
                            </Badge>
                          </td>
                          <td>{formatPercent(item.qualityScore)}</td>
                          <td>{item.version}</td>
                          <td>{formatDateTime(item.updatedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <TechnicalDetails
                  title="Технические сведения (ID записей)"
                  entries={items.map((item) => ({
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
