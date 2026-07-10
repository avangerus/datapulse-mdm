import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { Field, MutationStatus, Panel } from "../../shared/ui/primitives";

export type MatchActionsProps = Readonly<{
  matchCaseId: string;
  onDone: () => void;
}>;

type ActionKind = "merge" | "no-match" | "cannot-link" | "defer";

function runAction(kind: ActionKind, matchCaseId: string, reason: string): Promise<AcceptedCommand> {
  switch (kind) {
    case "merge":
      return invoke<AcceptedCommand>("mergeMatchCase", mutationContext(), {
        params: { matchCaseId },
        body: { reason },
      });
    case "no-match":
      return invoke<AcceptedCommand>("rejectMatchCase", mutationContext(), {
        params: { matchCaseId },
        body: { reason, resolution: "no-match" },
      });
    case "cannot-link":
      return invoke<AcceptedCommand>("rejectMatchCase", mutationContext(), {
        params: { matchCaseId },
        body: { reason, resolution: "cannot-link" },
      });
    case "defer":
      return invoke<AcceptedCommand>("rejectMatchCase", mutationContext(), {
        params: { matchCaseId },
        body: { reason, resolution: "defer" },
      });
  }
}

export function MatchActions(props: MatchActionsProps) {
  const [reason, setReason] = useState("");
  const mutation = useApiMutation((kind: ActionKind) => runAction(kind, props.matchCaseId, reason));

  const canAct = reason.trim().length >= 3;
  const busy = mutation.state.kind === "busy";

  async function handle(kind: ActionKind) {
    const ok = await mutation.execute(kind);
    if (ok) props.onDone();
  }

  return (
    <Panel title="Действия">
      <Field label="Причина">
        <textarea value={reason} rows={3} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <div className="dp-actions">
        <button className="dp-button" disabled={!canAct || busy} onClick={() => handle("merge")}>
          Объединить
        </button>
        <button className="dp-button secondary" disabled={!canAct || busy} onClick={() => handle("no-match")}>
          Не дубль
        </button>
        <button className="dp-button danger" disabled={!canAct || busy} onClick={() => handle("cannot-link")}>
          Нельзя связывать
        </button>
        <button className="dp-button secondary" disabled={!canAct || busy} onClick={() => handle("defer")}>
          Отложить
        </button>
      </div>
      <MutationStatus state={mutation.state} doneMessage="Решение принято" />
    </Panel>
  );
}
