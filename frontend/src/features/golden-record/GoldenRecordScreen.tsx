import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke, invokeWithMeta } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, GoldenRecord } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, formatValue } from "../../shared/format";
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
          const title = first !== undefined ? formatValue(first) : "Без названия";
          return (
            <>
              <Panel title={title}>
                <div className="dp-meta">
                  <Badge tone={statusTone(golden.lifecycleState)}>{label("lifecycleState", golden.lifecycleState)}</Badge>{" "}
                  Качество: {formatPercent(golden.qualityScore)} · Версия: {golden.version} · Тип: {golden.entityType}
                </div>
                <div className="dp-actions">
                  <button
                    type="button"
                    className="dp-button secondary"
                    onClick={() => navigate(`/entities/${props.entityType}/${props.entityId}/lineage`)}
                  >
                    История происхождения
                  </button>
                </div>
                <TechnicalDetails
                  entries={[
                    { label: "entityId", value: golden.entityId },
                    { label: "entityType", value: golden.entityType },
                    { label: "schemaVersion", value: String(golden.schemaVersion) },
                  ]}
                />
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
                      <EmptyState
                        title="Активных заявок нет"
                        message="Для этой мастер-записи ещё не создано заявок на изменение."
                        hint="Создайте заявку в блоке «Новая заявка на изменение» ниже."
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
                                <th>Создана</th>
                              </tr>
                            </thead>
                            <tbody>
                              {page.items.map((item) => (
                                <tr key={item.changeRequestId}>
                                  <td>
                                    <a href={`#/change-requests/${item.changeRequestId}`}>{item.reason}</a>
                                  </td>
                                  <td>
                                    <Badge tone={statusTone(item.status)}>
                                      {label("changeRequestStatus", item.status)}
                                    </Badge>
                                  </td>
                                  <td>{item.requestedBy}</td>
                                  <td>{formatDateTime(item.createdAt)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <TechnicalDetails
                          title="Технические сведения (ID заявок)"
                          entries={page.items.map((item) => ({ label: item.reason, value: item.changeRequestId }))}
                        />
                      </>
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
