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
  lifecycleState: string;
  onlyLowQuality: boolean;
}>;

const DEFAULT_FILTERS: Filters = { entityType: "", q: "", lifecycleState: "", onlyLowQuality: false };

// Master-records list. Business columns only (название, ИНН, статус, качество, источники);
// entity UUIDs stay in «Технические сведения». Rows open the Golden Record on click.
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

  const visible = applied.onlyLowQuality ? items.filter((item) => item.qualityScore < 1) : items;

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Golden Records</div>
          <h1>Мастер-данные поставщиков</h1>
          <p>
            Единые проверенные записи о поставщиках с происхождением каждого значения. Найдите поставщика по
            названию или ИНН и откройте карточку.
          </p>
        </div>
      </div>

      <Panel>
        <div className="dp-filters">
          <Field label="Тип объекта">
            <EntityTypeSelect value={filters.entityType} onChange={setEntityType} />
          </Field>
          <Field label="Поиск (название или ИНН)">
            <input
              value={filters.q}
              placeholder="ООО «Вектор» или 7704123456"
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
                title="Поставщики не найдены"
                message="По заданным условиям мастер-записей нет."
                hint="Измените условия поиска. Новые записи появляются после загрузки данных из источников и расчёта мастер-записи."
                actionHref="#/ingestion"
                actionLabel="Загрузить данные"
              />
            ) : (
              <>
                <div className="dp-table-scroll">
                  <table className="dp-table">
                    <thead>
                      <tr>
                        <th>Поставщик</th>
                        <th>ИНН</th>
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
                          <td>{item.taxId ?? "—"}</td>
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
