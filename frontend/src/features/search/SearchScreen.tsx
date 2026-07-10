import { useLayoutEffect, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityPage, GoldenRecordSummary } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { Badge, EmptyState, Field, Panel, QueryView, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, shortId } from "../../shared/format";

export type SearchScreenProps = Readonly<{ route: Route }>;

type Filters = Readonly<{
  entityType: string;
  q: string;
  externalId: string;
  sourceSystem: string;
  lifecycleState: string;
}>;

const DEFAULT_FILTERS: Filters = {
  entityType: "supplier",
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

  function handleSearch() {
    setApplied(filters);
    setPageToken(undefined);
  }

  function handleMore() {
    if (nextPageToken !== undefined) setPageToken(nextPageToken);
  }

  return (
    <div>
      <Panel title="Поиск сущностей">
        <div className="dp-filters">
          <Field label="Тип сущности">
            <input
              value={filters.entityType}
              onChange={(event) => setFilters({ ...filters, entityType: event.target.value })}
            />
          </Field>
          <Field label="Поисковая строка">
            <input value={filters.q} onChange={(event) => setFilters({ ...filters, q: event.target.value })} />
          </Field>
          <Field label="Внешний ID">
            <input
              value={filters.externalId}
              onChange={(event) => setFilters({ ...filters, externalId: event.target.value })}
            />
          </Field>
          <Field label="Система-источник">
            <input
              value={filters.sourceSystem}
              onChange={(event) => setFilters({ ...filters, sourceSystem: event.target.value })}
            />
          </Field>
          <Field label="Состояние ЖЦ">
            <input
              value={filters.lifecycleState}
              onChange={(event) => setFilters({ ...filters, lifecycleState: event.target.value })}
            />
          </Field>
          <button className="dp-button" onClick={handleSearch}>
            Найти
          </button>
        </div>
        <QueryView state={state}>
          {() =>
            items.length === 0 ? (
              <EmptyState message="Ничего не найдено" />
            ) : (
              <>
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Название</th>
                      <th>Версия</th>
                      <th>Состояние ЖЦ</th>
                      <th>Качество</th>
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
                        <td>{item.displayName ?? shortId(item.entityId)}</td>
                        <td>{item.version}</td>
                        <td>
                          <Badge tone={statusTone(item.lifecycleState)}>{item.lifecycleState}</Badge>
                        </td>
                        <td>{formatPercent(item.qualityScore)}</td>
                        <td>{formatDateTime(item.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {nextPageToken === undefined ? null : (
                  <div className="dp-actions">
                    <button className="dp-button secondary" onClick={handleMore}>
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
