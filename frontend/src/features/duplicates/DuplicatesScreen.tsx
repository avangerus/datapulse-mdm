import { useLayoutEffect, useRef, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { MatchCasePage, MatchCaseStatus, MatchCaseSummary } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { useModelCatalog } from "../../shared/model-presentation";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { formatDateTime, formatScore } from "../../shared/format";
import { DuplicateComparisonScreen } from "./DuplicateComparisonScreen";

export type DuplicatesScreenProps = Readonly<{ route: Route }>;

// #/duplicates -> list; #/duplicates/{matchCaseId} -> comparison (reuses the detail screen
// via a synthesized match-cases route so its segment indexing still works).
export function DuplicatesScreen(props: DuplicatesScreenProps) {
  const matchCaseId = props.route.segments[1];
  if (matchCaseId !== undefined) {
    const detailRoute: Route = {
      path: `/match-cases/${matchCaseId}`,
      segments: ["match-cases", matchCaseId],
      query: {},
    };
    return <DuplicateComparisonScreen route={detailRoute} />;
  }
  // Entity-scoped context comes from the URL so refresh/back keep it. Keying the list on entityId gives
  // a clean state reset when the scope changes (open a record's duplicates -> reset to the full queue).
  const entityId = props.route.query["entityId"] ?? "";
  return (
    <DuplicatesList
      key={entityId === "" ? "all" : entityId}
      initialEntityType={props.route.query["entityType"] ?? ""}
      entityId={entityId}
      entityName={props.route.query["name"] ?? ""}
    />
  );
}

const STATUS_OPTIONS: readonly MatchCaseStatus[] = ["open", "merged", "rejected", "superseded"];

type Filters = Readonly<{ entityType: string; status: MatchCaseStatus; minScore: string }>;

function DuplicatesList(
  props: Readonly<{ initialEntityType: string; entityId: string; entityName: string }>,
) {
  const scoped = props.entityId !== "";
  const catalog = useModelCatalog();
  const initial: Filters = { entityType: props.initialEntityType, status: "open", minScore: "" };
  const [filters, setFilters] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>(initial);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly MatchCaseSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const query = useApiQuery(() => {
    const minScoreValue = applied.minScore.trim() === "" ? undefined : Number(applied.minScore);
    const requestQuery: QueryParams = {
      pageSize: 50,
      status: applied.status,
      ...(scoped ? { entityId: props.entityId } : {}),
      ...(applied.entityType !== "" ? { entityType: applied.entityType } : {}),
      ...(minScoreValue !== undefined && !Number.isNaN(minScoreValue) ? { minScore: minScoreValue } : {}),
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<MatchCasePage>("listMatchCases", readContext(), { query: requestQuery });
  }, [applied, pageToken]);

  // Append exactly once per delivered page (same defect and same fix as the master-data list). The
  // key identifies the QUERY, not just the page, so a changed filter still re-renders the list.
  const appendedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const state = query.state;
    if (state.kind !== "ready") return;
    const key = `${JSON.stringify(applied)}|${scoped ? props.entityId : ""}|${pageToken ?? ""}`;
    if (appendedRef.current === key) return;
    appendedRef.current = key;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.state]);

  function handleSearch() {
    setApplied(filters);
    setPageToken(undefined);
  }

  function handleMore() {
    if (nextPageToken !== undefined) setPageToken(nextPageToken);
  }

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Разбор дублей</div>
          <h1>Проверка дублей</h1>
          <p>
            Кандидаты в дубликаты, которые нашёл механизм сопоставления. Откройте кандидата, чтобы увидеть
            сравнение, сработавшие правила и итоговую схожесть.
          </p>
        </div>
      </div>
      {scoped ? (
        <div className="dp-scope-chip">
          <span>
            Показаны дубли записи: <b>{props.entityName === "" ? "выбранная запись" : props.entityName}</b>
          </span>
          <button className="dp-button secondary" type="button" onClick={() => navigate("/duplicates")}>
            Показать всю очередь
          </button>
        </div>
      ) : null}
      <Panel>
      <div className="dp-filters">
        <Field label="Тип сущности">
          {/* Cross-type triage queue: the unfiltered load shows candidates of ALL types, so the control
              must stay «любой» to match it. autoSelect would flip it to the first model while the applied
              query stays unfiltered — a desync where a default «Найти» empties a non-empty queue. */}
          <EntityTypeSelect value={filters.entityType} onChange={(value) => setFilters({ ...filters, entityType: value })} includeAny autoSelect={false} />
        </Field>
        <Field label="Статус">
          <select
            value={filters.status}
            onChange={(event) => setFilters({ ...filters, status: event.target.value as MatchCaseStatus })}
          >
            {STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>
                {label("matchCaseStatus", status)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Мин. схожесть, %">
          <input
            type="number"
            value={filters.minScore}
            onChange={(event) => setFilters({ ...filters, minScore: event.target.value })}
          />
        </Field>
        <button className="dp-button" type="button" onClick={handleSearch}>
          Найти
        </button>
      </div>

      <QueryView state={query.state}>
        {() =>
          items.length === 0 ? (
            <EmptyState
              title="Кандидатов в дубликаты нет"
              message="Механизм сопоставления пока не нашёл записей об одной сущности для выбранного фильтра."
              hint="Кандидаты появляются, когда в системе оказываются похожие записи об одной сущности."
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Тип сущности</th>
                      <th>Решение</th>
                      <th>Балл совпадения</th>
                      <th>Статус</th>
                      <th>Создано</th>
                      <th>Разобрано</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr
                        key={item.matchCaseId}
                        className="clickable"
                        onClick={() => navigate(`/duplicates/${item.matchCaseId}`)}
                      >
                        <td>{catalog.typeLabel(item.entityType)}</td>
                        <td>
                          <Badge tone={statusTone(item.decision)}>{label("matchDecision", item.decision)}</Badge>
                        </td>
                        <td>{formatScore(item.score)}</td>
                        <td>
                          <Badge tone={statusTone(item.status)}>{label("matchCaseStatus", item.status)}</Badge>
                        </td>
                        <td>{formatDateTime(item.createdAt)}</td>
                        <td>
                          {item.resolvedAt === undefined
                            ? "—"
                            : `${formatDateTime(item.resolvedAt)} · ${item.resolvedBy ?? "—"}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TechnicalDetails
                title="Технические сведения (ID дел)"
                entries={items.map((item) => ({ label: item.entityType, value: item.matchCaseId }))}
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
