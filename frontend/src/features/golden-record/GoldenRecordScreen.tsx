import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke, invokeWithMeta } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, GoldenRecord } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { Badge, EmptyState, Panel, QueryView, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, formatValue, shortId } from "../../shared/format";
import { AttributeTable } from "./AttributeTable";
import { SourcesPanel } from "./SourcesPanel";
import { HistoryPanel } from "./HistoryPanel";
import { ChangeRequestForm } from "./ChangeRequestForm";
import { QualityPanel } from "./QualityPanel";
import { OverridesPanel } from "./OverridesPanel";
import { LifecycleActions } from "./LifecycleActions";

export type GoldenRecordScreenProps = Readonly<{ route: Route }>;

export function GoldenRecordScreen(props: GoldenRecordScreenProps) {
  const entityType = props.route.segments[1];
  const entityId = props.route.segments[2];

  if (entityType === undefined || entityId === undefined) {
    return <EmptyState message="Не указана сущность" />;
  }

  return <GoldenRecordScreenBody entityType={entityType} entityId={entityId} />;
}

type BodyProps = Readonly<{ entityType: string; entityId: string }>;

function GoldenRecordScreenBody(props: BodyProps) {
  const goldenQuery = useApiQuery(
    () =>
      invokeWithMeta<GoldenRecord>("getGoldenRecord", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
      }),
    [props.entityType, props.entityId],
  );

  const requestsQuery = useApiQuery(
    () =>
      invoke<ChangeRequestPage>("listChangeRequests", readContext(), {
        query: { entityId: props.entityId, pageSize: 10 },
      }),
    [props.entityId],
  );

  return (
    <div>
      <QueryView state={goldenQuery.state}>
        {(result) => {
          const golden = result.body;
          const payloadValues = Object.values(golden.payload);
          const first = payloadValues[0];
          const title = first !== undefined ? formatValue(first) : golden.entityId;
          return (
            <>
              <Panel title={title}>
                <div className="dp-meta">
                  <Badge tone={statusTone(golden.lifecycleState)}>{golden.lifecycleState}</Badge>{" "}
                  Качество: {formatPercent(golden.qualityScore)} · Версия: {golden.version}
                </div>
                <div className="dp-actions">
                  <button
                    className="dp-button secondary"
                    onClick={() => navigate(`/entities/${props.entityType}/${props.entityId}/lineage`)}
                  >
                    Lineage
                  </button>
                </div>
              </Panel>

              <Panel title="Атрибуты">
                <AttributeTable provenance={golden.provenance} payload={golden.payload} />
              </Panel>

              <SourcesPanel entityType={props.entityType} entityId={props.entityId} onChanged={goldenQuery.reload} />

              <HistoryPanel entityType={props.entityType} entityId={props.entityId} />

              <Panel title="Активные заявки">
                <QueryView state={requestsQuery.state}>
                  {(page) =>
                    page.items.length === 0 ? (
                      <EmptyState message="Заявок нет" />
                    ) : (
                      <table className="dp-table">
                        <thead>
                          <tr>
                            <th>ID</th>
                            <th>Статус</th>
                            <th>Причина</th>
                            <th>Автор</th>
                            <th>Создана</th>
                          </tr>
                        </thead>
                        <tbody>
                          {page.items.map((item) => (
                            <tr key={item.changeRequestId}>
                              <td>
                                <a href={`#/change-requests/${item.changeRequestId}`}>
                                  {shortId(item.changeRequestId)}
                                </a>
                              </td>
                              <td>
                                <Badge tone={statusTone(item.status)}>{item.status}</Badge>
                              </td>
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

              <ChangeRequestForm
                entityId={props.entityId}
                baseVersion={golden.version}
                onCreated={() => {
                  goldenQuery.reload();
                  requestsQuery.reload();
                }}
              />

              <QualityPanel
                entityType={props.entityType}
                entityId={props.entityId}
                onChanged={goldenQuery.reload}
              />

              <OverridesPanel
                entityType={props.entityType}
                entityId={props.entityId}
                onChanged={goldenQuery.reload}
              />

              <LifecycleActions
                entityType={props.entityType}
                entityId={props.entityId}
                currentVersion={golden.version}
                lifecycleState={golden.lifecycleState}
                onChanged={goldenQuery.reload}
              />
            </>
          );
        }}
      </QueryView>
    </div>
  );
}
