import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { Badge, Field, MutationStatus, Panel, statusTone } from "../../shared/ui/primitives";

export type LifecycleActionsProps = Readonly<{
  entityType: string;
  entityId: string;
  currentVersion: number;
  lifecycleState: string;
  onChanged?: () => void;
}>;

export function LifecycleActions(props: LifecycleActionsProps) {
  const [event, setEvent] = useState("publish");
  const [reason, setReason] = useState("");

  const mutation = useApiMutation(() =>
    invoke<AcceptedCommand>("transitionEntityLifecycle", mutationContext(), {
      params: { entityType: props.entityType, entityId: props.entityId },
      body: { event, baseVersion: props.currentVersion, reason },
    }),
  );

  const approval = useApiMutation(() =>
    invoke<AcceptedCommand>("approveEntityLifecycle", mutationContext(), {
      params: { entityType: props.entityType, entityId: props.entityId },
      body: { event, baseVersion: props.currentVersion, reason },
    }),
  );

  async function handleSubmit() {
    const ok = await mutation.execute();
    if (ok) {
      setReason("");
      props.onChanged?.();
    }
  }

  async function handleApprove() {
    const ok = await approval.execute();
    if (ok) {
      setReason("");
      props.onChanged?.();
    }
  }

  const canSubmit = event.trim().length > 0 && reason.trim().length >= 3;

  return (
    <Panel title="Жизненный цикл">
      <div className="dp-meta">
        <Badge tone={statusTone(props.lifecycleState)}>{props.lifecycleState}</Badge>
      </div>
      <div className="dp-filters">
        <Field label="Событие">
          <input value={event} onChange={(ev) => setEvent(ev.target.value)} />
        </Field>
      </div>
      <Field label="Причина">
        <textarea value={reason} rows={2} onChange={(ev) => setReason(ev.target.value)} />
      </Field>
      <div className="dp-actions">
        <button className="dp-button secondary" disabled={!canSubmit} onClick={handleApprove}>
          Согласовать
        </button>
        <button className="dp-button" disabled={!canSubmit} onClick={handleSubmit}>
          Выполнить переход
        </button>
      </div>
      <MutationStatus state={approval.state} doneMessage="Согласование записано" />
      <MutationStatus state={mutation.state} doneMessage="Переход принят" />
    </Panel>
  );
}
