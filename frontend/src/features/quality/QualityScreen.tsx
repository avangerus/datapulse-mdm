import { useLayoutEffect, useRef, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityPage, GoldenRecordSummary } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { formatDateTime, formatPercent } from "../../shared/format";

export type QualityScreenProps = Readonly<{ route: Route }>;

// There is no tenant-wide quality-issues endpoint. This screen honestly lists master
// records of a chosen type, highlighting those with a reduced quality score. Opening a
// record shows its own quality issues (QualityPanel on the card).
export function QualityScreen(_props: QualityScreenProps) {
  const [entityType, setEntityType] = useState("");
  const [onlyLowQuality, setOnlyLowQuality] = useState(true);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly GoldenRecordSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const query = useApiQuery(() => {
    if (entityType === "") return Promise.resolve<EntityPage>({ items: [] });
    const requestQuery: QueryParams = {
      pageSize: 50,
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<EntityPage>("listEntities", readContext(), { params: { entityType }, query: requestQuery });
  }, [entityType, pageToken]);

  // Append exactly once per delivered page: with `pageToken` as a dependency the effect re-ran with
  // the previous state and appended the previous page a second time (same defect as the master-data
  // list). The key identifies the QUERY, not just the page, so switching type still renders.
  const appendedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const state = query.state;
    if (state.kind !== "ready") return;
    const key = `${entityType}|${pageToken ?? ""}`;
    if (appendedRef.current === key) return;
    appendedRef.current = key;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.state]);

  function resetPaging() {
    setPageToken(undefined);
    setItems([]);
  }

  const visible = onlyLowQuality ? items.filter((item) => item.qualityScore < 1) : items;

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Контроль качества</div>
          <h1>Качество данных</h1>
          <p>
            Проблемы качества привязаны к конкретной мастер-записи. Здесь — записи с пониженным качеством для
            выбранного типа; откройте запись, чтобы увидеть конкретные проблемы и решить их.
          </p>
        </div>
      </div>
      <Panel>
      <div className="dp-filters">
        <Field label="Тип сущности *">
          <EntityTypeSelect
            value={entityType}
            onChange={(value) => {
              setEntityType(value);
              resetPaging();
            }}
          />
        </Field>
        <Field label="Показывать">
          <select
            value={onlyLowQuality ? "low" : "all"}
            onChange={(event) => setOnlyLowQuality(event.target.value === "low")}
          >
            <option value="low">Только пониженное качество</option>
            <option value="all">Все записи</option>
          </select>
        </Field>
      </div>

      <QueryView state={query.state}>
        {() =>
          visible.length === 0 ? (
            <EmptyState
              title={onlyLowQuality ? "Записей с пониженным качеством нет" : "Мастер-записей нет"}
              message={
                onlyLowQuality
                  ? "Для выбранного типа все записи имеют максимальный балл качества либо записей ещё нет."
                  : "Для выбранного типа пока нет мастер-записей."
              }
              hint="Проблемы качества появляются после расчёта мастер-записи."
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Название</th>
                      <th>Качество</th>
                      <th>Состояние</th>
                      <th>Версия</th>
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
                        <td>{item.displayName ?? "Без названия"}</td>
                        <td>
                          <Badge tone={item.qualityScore < 1 ? "warn" : "ok"}>{formatPercent(item.qualityScore)}</Badge>
                        </td>
                        <td>
                          <Badge tone={statusTone(item.lifecycleState)}>{label("lifecycleState", item.lifecycleState)}</Badge>
                        </td>
                        <td>{item.version}</td>
                        <td>{formatDateTime(item.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TechnicalDetails
                title="Технические сведения (ID записей)"
                entries={visible.map((item) => ({ label: item.displayName ?? "Без названия", value: item.entityId }))}
              />
              {nextPageToken === undefined ? null : (
                <div className="dp-actions">
                  <button
                    className="dp-button secondary"
                    type="button"
                    onClick={() => {
                      if (nextPageToken !== undefined) setPageToken(nextPageToken);
                    }}
                  >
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
