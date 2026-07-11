import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand, ChangeOperation } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Field, MutationStatus, Panel, ReasonField } from "../../shared/ui/primitives";

export type ChangeRequestFormProps = Readonly<{
  entityId: string;
  baseVersion: number;
  onCreated: () => void;
}>;

type OperationRow = Readonly<{
  id: number;
  op: ChangeOperation["op"];
  path: string;
  value: string;
}>;

let nextRowId = 1;

function createRow(): OperationRow {
  return { id: nextRowId++, op: "replace", path: "", value: "" };
}

export function ChangeRequestForm(props: ChangeRequestFormProps) {
  const [rows, setRows] = useState<readonly OperationRow[]>([]);
  const [reason, setReason] = useState("");

  const mutation = useApiMutation(() =>
    invoke<AcceptedCommand>("createChangeRequest", mutationContext(), {
      params: { entityId: props.entityId },
      body: {
        baseVersion: props.baseVersion,
        reason,
        changes: rows.map(
          (row): ChangeOperation =>
            row.op === "remove" ? { op: row.op, path: row.path } : { op: row.op, path: row.path, value: row.value },
        ),
      },
    }),
  );

  function addRow() {
    setRows((prev) => [...prev, createRow()]);
  }

  function updateRow(id: number, patch: Partial<OperationRow>) {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  function removeRow(id: number) {
    setRows((prev) => prev.filter((row) => row.id !== id));
  }

  async function handleSubmit() {
    const ok = await mutation.execute();
    if (ok) {
      setRows([]);
      setReason("");
      props.onCreated();
    }
  }

  const canSubmit = rows.length > 0 && reason.trim().length >= 3;

  return (
    <Panel title="Новая заявка на изменение">
      {rows.map((row) => (
        <div key={row.id} className="dp-filters">
          <Field label="Операция">
            <select
              value={row.op}
              onChange={(event) => updateRow(row.id, { op: event.target.value as ChangeOperation["op"] })}
            >
              <option value="replace">{label("patchOp", "replace")}</option>
              <option value="add">{label("patchOp", "add")}</option>
              <option value="remove">{label("patchOp", "remove")}</option>
              <option value="test">{label("patchOp", "test")}</option>
            </select>
          </Field>
          <Field label="Путь *">
            <input
              value={row.path}
              placeholder="/legalName"
              onChange={(event) => updateRow(row.id, { path: event.target.value })}
            />
          </Field>
          {row.op === "remove" ? null : (
            <Field label="Значение">
              <input value={row.value} onChange={(event) => updateRow(row.id, { value: event.target.value })} />
            </Field>
          )}
          <button type="button" className="dp-button secondary" onClick={() => removeRow(row.id)}>
            Удалить
          </button>
        </div>
      ))}
      <div className="dp-actions">
        <button type="button" className="dp-button secondary" onClick={addRow}>
          Добавить операцию
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="dp-field-hint">Добавьте хотя бы одну операцию изменения.</p>
      ) : null}
      <ReasonField value={reason} onChange={setReason} rows={3} />
      <div className="dp-actions">
        <button type="button" className="dp-button" disabled={!canSubmit} onClick={handleSubmit}>
          Создать заявку
        </button>
      </div>
      <MutationStatus state={mutation.state} doneMessage="Заявка создана" />
    </Panel>
  );
}
