import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { MutationStatus, Panel, ReasonField } from "../../shared/ui/primitives";

export type MatchActionsProps = Readonly<{
  matchCaseId: string;
  onDone: () => void;
}>;

type ActionKind = "merge" | "no-match" | "cannot-link" | "defer";

const CONFIRM: Readonly<Record<ActionKind, string | undefined>> = {
  merge: "Записи будут объединены в один кластер, эталонная запись пересчитается. Исходные записи сохранятся, но связь можно будет разорвать только вручную.",
  "cannot-link": "Эти записи больше никогда не будут предлагаться как дубли друг друга. Отменить запрет можно только вручную.",
  "no-match": undefined,
  defer: undefined,
};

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
  const [pending, setPending] = useState<ActionKind | undefined>(undefined);
  const mutation = useApiMutation((kind: ActionKind) => runAction(kind, props.matchCaseId, reason));

  const canAct = reason.trim().length >= 3;
  const busy = mutation.state.kind === "busy";

  async function execute(kind: ActionKind) {
    const ok = await mutation.execute(kind);
    setPending(undefined);
    if (ok) props.onDone();
  }

  function handle(kind: ActionKind) {
    if (!canAct) return;
    if (CONFIRM[kind] !== undefined) {
      setPending(kind);
      return;
    }
    void execute(kind);
  }

  return (
    <Panel title="Решение по дублю">
      <p className="dp-caption">Укажите причину — она сохраняется в аудите. Опасные действия требуют подтверждения.</p>
      <ReasonField value={reason} onChange={setReason} rows={3} />
      <div className="dp-actions">
        <button type="button" className="dp-button" disabled={!canAct || busy} onClick={() => handle("merge")}>
          Объединить
        </button>
        <button className="dp-button secondary" disabled={!canAct || busy} onClick={() => handle("no-match")}>
          Не дубль
        </button>
        <button className="dp-button danger" disabled={!canAct || busy} onClick={() => handle("cannot-link")}>
          Никогда не связывать
        </button>
        <button className="dp-button secondary" disabled={!canAct || busy} onClick={() => handle("defer")}>
          Отложить
        </button>
      </div>

      {pending === undefined ? null : (
        <div className="dp-confirm" role="alertdialog" aria-label="Подтверждение действия">
          <p>{CONFIRM[pending]}</p>
          <div className="dp-actions" style={{ marginTop: 0 }}>
            <button className="dp-button danger" type="button" disabled={busy} onClick={() => void execute(pending)}>
              Подтвердить
            </button>
            <button className="dp-button secondary" type="button" disabled={busy} onClick={() => setPending(undefined)}>
              Отмена
            </button>
          </div>
        </div>
      )}

      <MutationStatus state={mutation.state} doneMessage="Решение принято" />
    </Panel>
  );
}
