import { useState } from "react";
import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke, invokeWithMeta } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, GoldenRecord } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { useEntityPresentation } from "../../shared/model-presentation";
import type { EntityPresentation } from "../../shared/model-presentation";
import { Badge, EmptyState, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, humanActor } from "../../shared/format";
import { AttributeTable } from "./AttributeTable";
import { SourcesPanel } from "./SourcesPanel";
import { HistoryPanel } from "./HistoryPanel";
import { ChangeRequestForm } from "./ChangeRequestForm";
import { QualityPanel } from "./QualityPanel";
import { OverridesPanel } from "./OverridesPanel";
import { LifecycleActions } from "./LifecycleActions";

export type GoldenRecordScreenProps = Readonly<{ route: Route }>;

type Tab = "overview" | "sources" | "quality" | "duplicates" | "history" | "requests";

const TABS: readonly (readonly [Tab, string])[] = [
  ["overview", "Обзор"],
  ["sources", "Исходные записи"],
  ["quality", "Качество"],
  ["duplicates", "Дубли"],
  ["history", "История и происхождение"],
  ["requests", "Заявки"],
];

function pickScalar(payload: Record<string, unknown>, key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const value = payload[key];
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

// Record title from the model's declared title attribute (S1 presentation contract) — no
// hard-coded business-field guessing. A legacy model without presentation gets an honest
// generic fallback.
function businessTitle(payload: Record<string, unknown>, presentation: EntityPresentation): string {
  const titled = pickScalar(payload, presentation.titleAttribute);
  if (titled !== undefined) return titled;
  return "Без названия";
}

// Subtitle chips: the declared list attributes with their model labels («ИНН 7707…» for supplier,
// «Подразделение R&D» for position) — generic, ordered as the model declares.
function subtitleValues(
  payload: Record<string, unknown>,
  presentation: EntityPresentation,
): readonly { label: string; value: string }[] {
  return presentation.listColumns
    .map((column) => ({ label: column.label, value: pickScalar(payload, column.attribute) }))
    .filter((entry): entry is { label: string; value: string } => entry.value !== undefined);
}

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
  const [tab, setTab] = useState<Tab>("overview");
  const presentation = useEntityPresentation(props.entityType);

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
      <div className="dp-actions" style={{ marginTop: 0, marginBottom: 12 }}>
        <button className="dp-button secondary" type="button" onClick={() => navigate("/entities")}>
          ← К списку
        </button>
      </div>

      <QueryView state={goldenQuery.state}>
        {(result) => {
          const golden = result.body;
          const title = businessTitle(golden.payload, presentation);
          const subtitle = subtitleValues(golden.payload, presentation);
          return (
            <>
              <Panel>
                <div className="dp-entity-head">
                  <div className="dp-entity-title">
                    <div className="dp-entity-icon" aria-hidden="true">
                      ◎
                    </div>
                    <div>
                      <div className="dp-eyebrow">Эталонная запись · версия {golden.version}</div>
                      <h2>{title}</h2>
                      <div className="dp-entity-sub">
                        {subtitle.map((entry) => (
                          <span key={entry.label}>
                            {entry.label} {entry.value} <span aria-hidden="true">·</span>
                          </span>
                        ))}
                        <span>{presentation.singular}</span>
                        <span>·</span>
                        <Badge tone={statusTone(golden.lifecycleState)}>
                          {label("lifecycleState", golden.lifecycleState)}
                        </Badge>
                        <span>·</span>
                        <span>Качество {formatPercent(golden.qualityScore)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="dp-actions" style={{ marginTop: 0 }}>
                    <button className="dp-button" type="button" onClick={() => setTab("requests")}>
                      Создать заявку
                    </button>
                  </div>
                </div>
                <div className="dp-tabs">
                  {TABS.map(([id, name]) => (
                    <button
                      key={id}
                      type="button"
                      className={id === tab ? "dp-tab active" : "dp-tab"}
                      onClick={() => setTab(id)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
                <TechnicalDetails
                  entries={[
                    { label: "entityId", value: golden.entityId },
                    { label: "entityType", value: golden.entityType },
                    { label: "schemaVersion", value: String(golden.schemaVersion) },
                  ]}
                />
              </Panel>

              {tab === "overview" ? (
                <Panel title="Эталонная запись">
                  <div className="dp-golden-banner">
                    <span className="dp-task-icon ok" aria-hidden="true">
                      ✓
                    </span>
                    <div>
                      <b>Единая проверенная запись собрана из данных источников</b>
                      <small>Для каждого значения показано, из какой системы оно взято и по какому правилу выбрано.</small>
                    </div>
                  </div>
                  <AttributeTable
                    provenance={golden.provenance}
                    payload={golden.payload}
                    attributeLabel={presentation.attributeLabel}
                    attributeType={presentation.attributeType}
                  />
                </Panel>
              ) : null}

              {tab === "sources" ? (
                <SourcesPanel entityType={props.entityType} entityId={props.entityId} onChanged={goldenQuery.reload} />
              ) : null}

              {tab === "quality" ? (
                <QualityPanel
                  entityType={props.entityType}
                  entityId={props.entityId}
                  attributeLabel={presentation.attributeLabel}
                  attributeType={presentation.attributeType}
                  onChanged={goldenQuery.reload}
                />
              ) : null}

              {tab === "duplicates" ? (
                <Panel title="Возможные дубли">
                  <p className="dp-caption">
                    Кандидаты в дубликаты именно для «{title}» открываются в очереди «Проверка дублей» с фильтром по
                    этой записи: там видно сравнение, понятное объяснение совпадения и предполагаемый результат
                    объединения. Фильтр можно снять и вернуться ко всей очереди.
                  </p>
                  <div className="dp-actions">
                    <button
                      className="dp-button"
                      type="button"
                      onClick={() =>
                        navigate(
                          `/duplicates?entityId=${encodeURIComponent(golden.entityId)}` +
                            `&entityType=${encodeURIComponent(golden.entityType)}` +
                            `&name=${encodeURIComponent(title)}`,
                        )
                      }
                    >
                      Показать дубли этой записи
                    </button>
                  </div>
                </Panel>
              ) : null}

              {tab === "history" ? (
                <>
                  <div className="dp-actions" style={{ marginTop: 0, marginBottom: 12 }}>
                    <button
                      className="dp-button secondary"
                      type="button"
                      onClick={() => navigate(`/entities/${props.entityType}/${props.entityId}/lineage`)}
                    >
                      Полная история происхождения
                    </button>
                  </div>
                  <HistoryPanel entityType={props.entityType} entityId={props.entityId} />
                </>
              ) : null}

              {tab === "requests" ? (
                <>
                  <Panel title="Активные заявки">
                    <QueryView state={requestsQuery.state}>
                      {(page) =>
                        page.items.length === 0 ? (
                          <EmptyState
                            title="Активных заявок нет"
                            message="Для этой мастер-записи ещё не создано заявок на изменение."
                            hint="Заполните форму ниже, чтобы предложить изменение."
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
                                      <td>{humanActor(item.requestedBy)}</td>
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
                    payload={golden.payload}
                    attributeLabel={presentation.attributeLabel}
                    attributeType={presentation.attributeType}
                    onCreated={() => {
                      goldenQuery.reload();
                      requestsQuery.reload();
                    }}
                  />

                  <details className="dp-tech">
                    <summary>Действия с жизненным циклом и ручные фиксации (для ответственного за данные)</summary>
                    <LifecycleActions
                      entityType={props.entityType}
                      entityId={props.entityId}
                      currentVersion={golden.version}
                      lifecycleState={golden.lifecycleState}
                      onChanged={goldenQuery.reload}
                    />
                    <OverridesPanel
                      entityType={props.entityType}
                      entityId={props.entityId}
                      payload={golden.payload}
                      attributeLabel={presentation.attributeLabel}
                      attributeType={presentation.attributeType}
                      onChanged={goldenQuery.reload}
                    />
                  </details>
                </>
              ) : null}
            </>
          );
        }}
      </QueryView>
    </div>
  );
}
