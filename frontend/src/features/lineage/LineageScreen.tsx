import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityLineage } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { EmptyState, Panel, QueryView, TechnicalDetails } from "../../shared/ui/primitives";
import { formatDateTime } from "../../shared/format";

export type LineageScreenProps = Readonly<{ route: Route }>;

export function LineageScreen(props: LineageScreenProps) {
  const entityType = props.route.segments[1];
  const entityId = props.route.segments[2];

  if (entityType === undefined || entityId === undefined) {
    return <EmptyState message="Не указана сущность" />;
  }

  return <LineageScreenBody entityType={entityType} entityId={entityId} />;
}

type BodyProps = Readonly<{ entityType: string; entityId: string }>;

function LineageScreenBody(props: BodyProps) {
  const { state } = useApiQuery(
    () =>
      invoke<EntityLineage>("getEntityLineage", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
      }),
    [props.entityType, props.entityId],
  );

  return (
    <div>
      <div className="dp-actions">
        <button
          className="dp-button secondary"
          onClick={() => navigate(`/entities/${props.entityType}/${props.entityId}`)}
        >
          К карточке
        </button>
      </div>
      <Panel title="История происхождения">
        <QueryView state={state}>
          {(data) =>
            data.timeline.length === 0 ? (
              <EmptyState
                title="История пуста"
                message="По этой мастер-записи ещё нет событий происхождения."
              />
            ) : (
              <>
                <div className="dp-table-scroll">
                  <table className="dp-table">
                    <thead>
                      <tr>
                        <th>Когда</th>
                        <th>Действие</th>
                        <th>Объект</th>
                        <th>Кто</th>
                        <th>Причина</th>
                        <th>Версия</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.timeline.map((event, index) => (
                        <tr key={`${event.occurredAt}-${index}`}>
                          <td>{formatDateTime(event.occurredAt)}</td>
                          <td>{event.action}</td>
                          <td>{event.objectType}</td>
                          <td>{event.actor}</td>
                          <td>{event.reason ?? "—"}</td>
                          <td>{event.newVersion ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <TechnicalDetails
                  title="Технические сведения (ID объектов)"
                  entries={data.timeline.map((event, index) => ({
                    label: `${index + 1}. ${event.objectType}`,
                    value: event.objectId,
                  }))}
                />
              </>
            )
          }
        </QueryView>
      </Panel>
    </div>
  );
}
