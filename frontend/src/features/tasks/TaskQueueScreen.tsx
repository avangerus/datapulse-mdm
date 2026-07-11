import { useLayoutEffect, useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type {
  ChangeRequestPage,
  ChangeRequestStatus,
  ChangeRequestSummary,
  MatchCasePage,
  MatchCaseStatus,
  MatchCaseSummary,
} from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { formatDateTime, formatPercent } from "../../shared/format";

export type TaskQueueScreenProps = Readonly<{ route: Route }>;

type Tab = "duplicates" | "change-requests";

export function TaskQueueScreen(_props: TaskQueueScreenProps) {
  const [tab, setTab] = useState<Tab>("duplicates");

  return (
    <div>
      <Panel title="Задачи">
        <p className="dp-caption">
          Задача — действие, требующее внимания специалиста. Задачи собираются из разных источников: разобрать
          дубликат, проверить проблему качества, согласовать заявку. Заявка на изменение — один из видов задач.
        </p>
        <div className="dp-actions">
          <button
            type="button"
            className={tab === "duplicates" ? "dp-button" : "dp-button secondary"}
            onClick={() => setTab("duplicates")}
          >
            Дубликаты на разбор
          </button>
          <button
            type="button"
            className={tab === "change-requests" ? "dp-button" : "dp-button secondary"}
            onClick={() => setTab("change-requests")}
          >
            Заявки на согласование
          </button>
        </div>
      </Panel>

      {tab === "duplicates" ? <DuplicatesTab /> : <ChangeRequestsTab />}
    </div>
  );
}

const MATCH_STATUS_OPTIONS: readonly MatchCaseStatus[] = ["open", "merged", "rejected", "superseded"];

type DuplicateFilters = Readonly<{ entityType: string; status: MatchCaseStatus; minScore: string }>;

const DEFAULT_DUPLICATE_FILTERS: DuplicateFilters = { entityType: "", status: "open", minScore: "" };

function DuplicatesTab() {
  const [filters, setFilters] = useState<DuplicateFilters>(DEFAULT_DUPLICATE_FILTERS);
  const [applied, setApplied] = useState<DuplicateFilters>(DEFAULT_DUPLICATE_FILTERS);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly MatchCaseSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const query = useApiQuery(() => {
    const minScoreValue = applied.minScore.trim() === "" ? undefined : Number(applied.minScore);
    const requestQuery: QueryParams = {
      pageSize: 50,
      status: applied.status,
      ...(applied.entityType !== "" ? { entityType: applied.entityType } : {}),
      ...(minScoreValue !== undefined && !Number.isNaN(minScoreValue) ? { minScore: minScoreValue } : {}),
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<MatchCasePage>("listMatchCases", readContext(), { query: requestQuery });
  }, [applied, pageToken]);

  useLayoutEffect(() => {
    const state = query.state;
    if (state.kind !== "ready") return;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.state, pageToken]);

  function handleSearch() {
    setApplied(filters);
    setPageToken(undefined);
  }

  function handleMore() {
    if (nextPageToken !== undefined) setPageToken(nextPageToken);
  }

  return (
    <Panel title="Дубликаты на разбор">
      <div className="dp-filters">
        <Field label="Тип сущности">
          <EntityTypeSelect value={filters.entityType} onChange={(value) => setFilters({ ...filters, entityType: value })} includeAny />
        </Field>
        <Field label="Статус">
          <select
            value={filters.status}
            onChange={(event) => setFilters({ ...filters, status: event.target.value as MatchCaseStatus })}
          >
            {MATCH_STATUS_OPTIONS.map((status) => (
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
              title="Дубликатов на разбор нет"
              message="Механизм сопоставления не нашёл кандидатов в дубликаты для выбранного фильтра."
              hint="Кандидаты появляются после загрузки похожих записей из источников."
              actionHref="#/ingestion"
              actionLabel="Загрузить данные"
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Тип сущности</th>
                      <th>Решение</th>
                      <th>Схожесть</th>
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
                        <td>{item.entityType}</td>
                        <td>
                          <Badge tone={statusTone(item.decision)}>{label("matchDecision", item.decision)}</Badge>
                        </td>
                        <td>{formatPercent(item.score)}</td>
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
  );
}

const CHANGE_REQUEST_STATUS_OPTIONS: readonly ChangeRequestStatus[] = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "published",
];

type ChangeRequestFilters = Readonly<{ status: ChangeRequestStatus }>;

const DEFAULT_CHANGE_REQUEST_FILTERS: ChangeRequestFilters = { status: "submitted" };

function ChangeRequestsTab() {
  const [filters, setFilters] = useState<ChangeRequestFilters>(DEFAULT_CHANGE_REQUEST_FILTERS);
  const [applied, setApplied] = useState<ChangeRequestFilters>(DEFAULT_CHANGE_REQUEST_FILTERS);
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly ChangeRequestSummary[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);

  const query = useApiQuery(() => {
    const requestQuery: QueryParams = {
      pageSize: 50,
      status: applied.status,
      ...(pageToken !== undefined ? { pageToken } : {}),
    };
    return invoke<ChangeRequestPage>("listChangeRequests", readContext(), { query: requestQuery });
  }, [applied, pageToken]);

  useLayoutEffect(() => {
    const state = query.state;
    if (state.kind !== "ready") return;
    setItems((prev) => (pageToken === undefined ? state.data.items : [...prev, ...state.data.items]));
    setNextPageToken(state.data.nextPageToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.state, pageToken]);

  function handleSearch() {
    setApplied(filters);
    setPageToken(undefined);
  }

  function handleMore() {
    if (nextPageToken !== undefined) setPageToken(nextPageToken);
  }

  return (
    <Panel title="Заявки на согласование">
      <div className="dp-filters">
        <Field label="Статус">
          <select
            value={filters.status}
            onChange={(event) => setFilters({ ...filters, status: event.target.value as ChangeRequestStatus })}
          >
            {CHANGE_REQUEST_STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>
                {label("changeRequestStatus", status)}
              </option>
            ))}
          </select>
        </Field>
        <button className="dp-button" type="button" onClick={handleSearch}>
          Найти
        </button>
      </div>

      <QueryView state={query.state}>
        {() =>
          items.length === 0 ? (
            <EmptyState
              title="Заявок на согласование нет"
              message="По выбранному статусу заявок не найдено."
              hint="Заявку можно создать из карточки мастер-записи."
              actionHref="#/entities"
              actionLabel="Открыть мастер-записи"
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Причина</th>
                      <th>Статус</th>
                      <th>Автор</th>
                      <th>Баз. версия</th>
                      <th>Создана</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr
                        key={item.changeRequestId}
                        className="clickable"
                        onClick={() => navigate(`/change-requests/${item.changeRequestId}`)}
                      >
                        <td>{item.reason}</td>
                        <td>
                          <Badge tone={statusTone(item.status)}>{label("changeRequestStatus", item.status)}</Badge>
                        </td>
                        <td>{item.requestedBy}</td>
                        <td>{item.baseVersion}</td>
                        <td>{formatDateTime(item.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TechnicalDetails
                title="Технические сведения (ID заявок)"
                entries={items.map((item) => ({ label: item.reason, value: item.changeRequestId }))}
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
  );
}
