import { useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, ChangeRequestStatus } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { Badge, EmptyState, Field, Panel, QueryView, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, shortId } from "../../shared/format";
import { ChangeRequestDetail } from "./ChangeRequestDetail";

export type ChangeRequestsScreenProps = Readonly<{ route: Route }>;

const STATUS_OPTIONS: readonly (ChangeRequestStatus | "all")[] = [
  "all",
  "draft",
  "submitted",
  "approved",
  "rejected",
  "published",
];

function statusLabel(status: ChangeRequestStatus | "all"): string {
  switch (status) {
    case "all":
      return "все";
    case "draft":
      return "draft";
    case "submitted":
      return "submitted";
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "published":
      return "published";
  }
}

export function ChangeRequestsScreen(props: ChangeRequestsScreenProps) {
  const changeRequestId = props.route.segments[1];

  if (changeRequestId !== undefined) {
    return <ChangeRequestDetail changeRequestId={changeRequestId} />;
  }

  return <ChangeRequestsQueue />;
}

type Filters = Readonly<{ status: ChangeRequestStatus | "all"; entityId: string }>;

const DEFAULT_FILTERS: Filters = { status: "all", entityId: "" };

function ChangeRequestsQueue() {
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [applied, setApplied] = useState<Filters>(DEFAULT_FILTERS);

  const query = useApiQuery(() => {
    const requestQuery: QueryParams = {
      pageSize: 50,
      ...(applied.status !== "all" ? { status: applied.status } : {}),
      ...(applied.entityId !== "" ? { entityId: applied.entityId } : {}),
    };
    return invoke<ChangeRequestPage>("listChangeRequests", readContext(), { query: requestQuery });
  }, [applied]);

  function handleSearch() {
    setApplied(filters);
  }

  return (
    <div>
      <Panel title="Заявки на изменение">
        <div className="dp-filters">
          <Field label="Статус">
            <select
              value={filters.status}
              onChange={(event) =>
                setFilters({ ...filters, status: event.target.value as ChangeRequestStatus | "all" })
              }
            >
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {statusLabel(status)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="ID сущности">
            <input
              value={filters.entityId}
              onChange={(event) => setFilters({ ...filters, entityId: event.target.value })}
            />
          </Field>
          <button className="dp-button" onClick={handleSearch}>
            Найти
          </button>
        </div>

        <QueryView state={query.state}>
          {(page) =>
            page.items.length === 0 ? (
              <EmptyState message="Заявок не найдено" />
            ) : (
              <table className="dp-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Сущность</th>
                    <th>Статус</th>
                    <th>Баз. версия</th>
                    <th>Причина</th>
                    <th>Автор</th>
                    <th>Создана</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((item) => (
                    <tr
                      key={item.changeRequestId}
                      className="clickable"
                      onClick={() => navigate(`/change-requests/${item.changeRequestId}`)}
                    >
                      <td>{shortId(item.changeRequestId)}</td>
                      <td>{shortId(item.entityId)}</td>
                      <td>
                        <Badge tone={statusTone(item.status)}>{item.status}</Badge>
                      </td>
                      <td>{item.baseVersion}</td>
                      <td>{item.reason}</td>
                      <td>{item.requestedBy}</td>
                      <td>{formatDateTime(item.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </QueryView>
      </Panel>
    </div>
  );
}
