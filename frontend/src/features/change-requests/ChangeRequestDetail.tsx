import { useState } from "react";
import { navigate } from "../../platform/router";
import { invoke, invokeWithMeta } from "../../platform/http";
import { canDecideChanges, canSubmitChanges, mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, ChangeRequestDetail as ChangeRequestDetailData } from "../../shared/api-types";
import { useApiMutation, useApiQuery, type MutationState } from "../../shared/use-api";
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
import { useEntityPresentation } from "../../shared/model-presentation";

export type ChangeRequestDetailProps = Readonly<{ changeRequestId: string }>;

type ChangeRequestDetailContentProps = Readonly<{
  detail: ChangeRequestDetailData;
  busy: boolean;
  canDecide: boolean;
  reason: string;
  onReasonChange: (value: string) => void;
  onAction: (action: Action) => void;
  mutationState: MutationState;
}>;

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

function ChangeRequestDetailContent(props: ChangeRequestDetailContentProps) {
  const presentation = useEntityPresentation(props.detail.entityType);
  const { detail } = props;

  return (
    <>
      <Panel title="Свойства заявки">
        <div className="dp-meta">
          <Badge tone={statusTone(detail.status)}>{label("changeRequestStatus", detail.status)}</Badge> Базовая версия: {detail.baseVersion} · Автор:{" "}
          {humanActor(detail.requestedBy)} · Создана: {formatDateTime(detail.createdAt)}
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
                <th scope="col">Операция</th>
                <th scope="col">Атрибут</th>
                <th scope="col">Значение</th>
              </tr>
            </thead>
            <tbody>
              {detail.changes.map((change, index) => (
                <tr key={`${change.path}-${index}`}>
                  <td>{label("patchOp", change.op)}</td>
                  <td>{presentation.attributeLabel(change.path)}</td>
                  <td>{formatValue(change.value, presentation.attributeType(change.path))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      {detail.status === "draft" || detail.status === "submitted" || detail.status === "approved" ? (
        <Panel title="Действия">
          {detail.status === "draft" ? (
            canSubmitChanges() ? (
              <div className="dp-actions">
                <button className="dp-button" disabled={props.busy} onClick={() => props.onAction("submit")}>
                  Отправить на согласование
                </button>
              </div>
            ) : (
              <p className="dp-field-hint">У вашей учётной записи нет права отправлять заявку на согласование (mdm:change).</p>
            )
          ) : null}
          {detail.status === "submitted" && canDecideChanges() ? (
            <>
              <ReasonField label="Причина решения" value={props.reason} onChange={props.onReasonChange} rows={3} />
              <div className="dp-actions">
                <button className="dp-button" disabled={!props.canDecide || props.busy} onClick={() => props.onAction("approve")}>
                  Согласовать
                </button>
                <button className="dp-button danger" disabled={!props.canDecide || props.busy} onClick={() => props.onAction("reject")}>
                  Отклонить
                </button>
              </div>
            </>
          ) : null}
          {detail.status === "approved" && canDecideChanges() ? (
            <div className="dp-actions">
              <button className="dp-button" disabled={props.busy} onClick={() => props.onAction("publish")}>
                Опубликовать
              </button>
            </div>
          ) : null}
          {detail.status !== "draft" && !canDecideChanges() ? (
            <p className="dp-field-hint">Для принятия решения по заявке нужна роль стюарда (mdm:steward).</p>
          ) : null}
          <MutationStatus state={props.mutationState} doneMessage="Команда принята" />
        </Panel>
      ) : null}
    </>
  );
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
        {(result) => (
          <ChangeRequestDetailContent
            detail={result.body}
            busy={busy}
            canDecide={canDecide}
            reason={reason}
            onReasonChange={setReason}
            onAction={handle}
            mutationState={mutation.state}
          />
        )}
      </QueryView>
    </div>
  );
}
