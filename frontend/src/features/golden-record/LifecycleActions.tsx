import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, Field, MutationStatus, Panel, ReasonField, statusTone } from "../../shared/ui/primitives";
import { LifecycleEventSelect } from "../../shared/ui/selectors";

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
        <Badge tone={statusTone(props.lifecycleState)}>{label("lifecycleState", props.lifecycleState)}</Badge>
      </div>
      <div className="dp-filters">
        <Field label="Событие">
          <LifecycleEventSelect value={event} onChange={setEvent} />
        </Field>
      </div>
      <p className="dp-caption">
        Точный список допустимых переходов для этой модели недоступен без отдельного API описания модели.
        Показаны типовые события; допустимость выбранного проверит сервер и отклонит недопустимое.
      </p>
      <ReasonField value={reason} onChange={setReason} />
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
