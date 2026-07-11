import { useState } from "react";
import { navigate } from "../../platform/router";
import { invoke, invokeWithMeta } from "../../platform/http";
import { mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, ChangeRequestDetail as ChangeRequestDetailData } from "../../shared/api-types";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import {
  Badge,
  EmptyState,
  MutationStatus,
  Panel,
  QueryView,
  ReasonField,
  TechnicalDetails,
  statusTone,
} from "../../shared/ui/primitives";
import { formatDateTime, formatValue, humanActor } from "../../shared/format";

export type ChangeRequestDetailProps = Readonly<{ changeRequestId: string }>;

type Action = "submit" | "approve" | "reject" | "publish";

function runAction(action: Action, changeRequestId: string, reason: string): Promise<AcceptedCommand> {
  switch (action) {
    case "submit":
      return invoke<AcceptedCommand>("submitChangeRequest", mutationContext(), {
        params: { changeRequestId },
      });
    case "approve":
      return invoke<AcceptedCommand>("approveChangeRequest", mutationContext(), {
        params: { changeRequestId },
        body: { reason },
      });
    case "reject":
      return invoke<AcceptedCommand>("rejectChangeRequest", mutationContext(), {
        params: { changeRequestId },
        body: { reason },
      });
    case "publish":
      return invoke<AcceptedCommand>("publishChangeRequest", mutationContext(), {
        params: { changeRequestId },
      });
  }
}

export function ChangeRequestDetail(props: ChangeRequestDetailProps) {
  const [reason, setReason] = useState("");
  const query = useApiQuery(
    () =>
      invokeWithMeta<ChangeRequestDetailData>("getChangeRequest", readContext(), {
        params: { changeRequestId: props.changeRequestId },
      }),
    [props.changeRequestId],
  );
  const mutation = useApiMutation((action: Action) => runAction(action, props.changeRequestId, reason));

  const busy = mutation.state.kind === "busy";
  const canDecide = reason.trim().length >= 3;

  async function handle(action: Action) {
    const ok = await mutation.execute(action);
    if (ok) query.reload();
  }

  return (
    <div>
      <div className="dp-actions">
        <button className="dp-button secondary" onClick={() => navigate("/change-requests")}>
          К списку
        </button>
      </div>

      <QueryView state={query.state}>
        {(result) => {
          const detail = result.body;
          return (
            <>
              <Panel title="Свойства заявки">
                <div className="dp-meta">
                  <Badge tone={statusTone(detail.status)}>{label("changeRequestStatus", detail.status)}</Badge> Базовая
                  версия: {detail.baseVersion} · Автор: {humanActor(detail.requestedBy)} · Создана:{" "}
                  {formatDateTime(detail.createdAt)}
                </div>
                {detail.decidedBy === undefined && detail.decidedAt === undefined ? null : (
                  <div className="dp-meta">
                    Решение: {humanActor(detail.decidedBy)} · {formatDateTime(detail.decidedAt)}
                  </div>
                )}
                <div className="dp-meta">Причина: {detail.reason}</div>
                <TechnicalDetails
                  entries={[
                    { label: "changeRequestId", value: detail.changeRequestId },
                    { label: "entityId", value: detail.entityId },
                    { label: "Автор (subject)", value: detail.requestedBy },
                    ...(detail.decidedBy === undefined ? [] : [{ label: "Решение (subject)", value: detail.decidedBy }]),
                  ]}
                />
              </Panel>

              <Panel title="Изменения">
                {detail.changes.length === 0 ? (
                  <EmptyState message="Изменений нет" />
                ) : (
                  <table className="dp-table">
                    <thead>
                      <tr>
                        <th>Операция</th>
                        <th>Путь</th>
                        <th>Значение</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.changes.map((change, index) => (
                        <tr key={`${change.path}-${index}`}>
                          <td>{label("patchOp", change.op)}</td>
                          <td>{change.path}</td>
                          <td>{formatValue(change.value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Panel>

              {detail.status === "draft" || detail.status === "submitted" || detail.status === "approved" ? (
                <Panel title="Действия">
                  {detail.status === "draft" ? (
                    <div className="dp-actions">
                      <button className="dp-button" disabled={busy} onClick={() => handle("submit")}>
                        Отправить на согласование
                      </button>
                    </div>
                  ) : null}
                  {detail.status === "submitted" ? (
                    <>
                      <ReasonField label="Причина решения" value={reason} onChange={setReason} rows={3} />
                      <div className="dp-actions">
                        <button className="dp-button" disabled={!canDecide || busy} onClick={() => handle("approve")}>
                          Согласовать
                        </button>
                        <button
                          className="dp-button danger"
                          disabled={!canDecide || busy}
                          onClick={() => handle("reject")}
                        >
                          Отклонить
                        </button>
                      </div>
                    </>
                  ) : null}
                  {detail.status === "approved" ? (
                    <div className="dp-actions">
                      <button className="dp-button" disabled={busy} onClick={() => handle("publish")}>
                        Опубликовать
                      </button>
                    </div>
                  ) : null}
                  <MutationStatus state={mutation.state} doneMessage="Команда принята" />
                </Panel>
              ) : null}
            </>
          );
        }}
      </QueryView>
    </div>
  );
}
