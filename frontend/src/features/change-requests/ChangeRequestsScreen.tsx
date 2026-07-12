import { useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import type { QueryParams } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, ChangeRequestStatus } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Field, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, humanActor } from "../../shared/format";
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
  return status === "all" ? "все" : label("changeRequestStatus", status);
}

export function ChangeRequestsScreen(props: ChangeRequestsScreenProps) {
  const changeRequestId = props.route.segments[1];

  if (changeRequestId !== undefined) {
    return <ChangeRequestDetail changeRequestId={changeRequestId} />;
  }

  return <ChangeRequestsQueue />;
}

type Filters = Readonly<{ status: ChangeRequestStatus | "all" }>;

const DEFAULT_FILTERS: Filters = { status: "all" };

function ChangeRequestsQueue() {
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [applied, setApplied] = useState<Filters>(DEFAULT_FILTERS);

  const query = useApiQuery(() => {
    const requestQuery: QueryParams = {
      pageSize: 50,
      ...(applied.status !== "all" ? { status: applied.status } : {}),
    };
    return invoke<ChangeRequestPage>("listChangeRequests", readContext(), { query: requestQuery });
  }, [applied]);

  function handleSearch() {
    setApplied(filters);
  }

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Согласование изменений</div>
          <h1>Заявки на изменения</h1>
          <p>
            Заявка — предлагаемое изменение мастер-записи, проходящее согласование. Опубликованные записи не
            редактируются напрямую; заявку по конкретной записи создают из её карточки.
          </p>
        </div>
      </div>
      <Panel>
        <div className="dp-filters">
          <Field label="Статус">
            <select
              value={filters.status}
              onChange={(event) => setFilters({ status: event.target.value as ChangeRequestStatus | "all" })}
            >
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {statusLabel(status)}
                </option>
              ))}
            </select>
          </Field>
          <button className="dp-button" type="button" onClick={handleSearch}>
            Найти
          </button>
        </div>

        <QueryView state={query.state}>
          {(page) =>
            page.items.length === 0 ? (
              <EmptyState
                title="Заявок нет"
                message="По выбранному статусу заявок на изменение не найдено."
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
                      {page.items.map((item) => (
                        <tr
                          key={item.changeRequestId}
                          className="clickable"
                          onClick={() => navigate(`/change-requests/${item.changeRequestId}`)}
                        >
                          <td>{item.reason}</td>
                          <td>
                            <Badge tone={statusTone(item.status)}>{label("changeRequestStatus", item.status)}</Badge>
                          </td>
                          <td>{humanActor(item.requestedBy)}</td>
                          <td>{item.baseVersion}</td>
                          <td>{formatDateTime(item.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <TechnicalDetails
                  title="Технические сведения (ID заявок и сущностей)"
                  entries={page.items.flatMap((item) => [
                    { label: `Заявка · ${item.reason}`, value: item.changeRequestId },
                    { label: `Сущность · ${item.reason}`, value: item.entityId },
                    { label: `Автор (subject) · ${item.reason}`, value: item.requestedBy },
                  ])}
                />
              </>
            )
          }
        </QueryView>
      </Panel>
    </div>
  );
}
