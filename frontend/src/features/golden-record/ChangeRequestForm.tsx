import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext } from "../../platform/session";
import type { AcceptedCommand, ChangeOperation, PublishedAttribute } from "../../shared/api-types";
import { useApiMutation } from "../../shared/use-api";
import { Field, MutationStatus, Panel, ReasonField } from "../../shared/ui/primitives";
import { SchemaField, inferFieldType } from "../../shared/ui/SchemaField";
import { formatValue } from "../../shared/format";

export type ChangeRequestFormProps = Readonly<{
  entityId: string;
  baseVersion: number;
  payload: Record<string, unknown>;
  /** Model-driven attribute label (S1 presentation contract), passed by the owning screen. */
  attributeLabel: (pathOrName: string) => string;
  attributeType: (pathOrName: string) => PublishedAttribute["type"] | undefined;
  onCreated: () => void;
}>;

type EditRow = Readonly<{ id: number; attribute: string; newValue: string }>;

let nextRowId = 1;

function createRow(attribute: string): EditRow {
  return { id: nextRowId++, attribute, newValue: "" };
}

function isStructured(type: PublishedAttribute["type"] | undefined): boolean {
  return type === "object" || type === "collection" || type === "reference";
}

// Human-readable change form: the steward picks an attribute, sees its current value and types the
// new one — no JSON Pointer paths or op codes in the primary UI. The equivalent JSON Patch is shown
// read-only in a collapsible technical block (that is exactly what is sent to the API).
export function ChangeRequestForm(props: ChangeRequestFormProps) {
  const attributes = Object.keys(props.payload);
  const [rows, setRows] = useState<readonly EditRow[]>(() =>
    attributes.length > 0 ? [createRow(attributes[0] ?? "")] : [],
  );
  const [reason, setReason] = useState("");

  function buildChanges(): readonly ChangeOperation[] {
    return rows
      .filter((row) => row.attribute.trim() !== "" && row.newValue.trim() !== "")
      .filter((row) => !isStructured(props.attributeType(row.attribute)))
      .map((row): ChangeOperation => {
        const op = Object.prototype.hasOwnProperty.call(props.payload, row.attribute) ? "replace" : "add";
        return { op, path: `/${row.attribute}`, value: row.newValue };
      });
  }

  const mutation = useApiMutation(() =>
    invoke<AcceptedCommand>("createChangeRequest", mutationContext(), {
      params: { entityId: props.entityId },
      body: { baseVersion: props.baseVersion, reason, changes: buildChanges() },
    }),
  );

  function addRow() {
    setRows((prev) => [...prev, createRow(attributes[0] ?? "")]);
  }
  function updateRow(id: number, patch: Partial<EditRow>) {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }
  function removeRow(id: number) {
    setRows((prev) => prev.filter((row) => row.id !== id));
  }

  async function handleSubmit() {
    const ok = await mutation.execute();
    if (ok) {
      setRows(attributes.length > 0 ? [createRow(attributes[0] ?? "")] : []);
      setReason("");
      props.onCreated();
    }
  }

  const changes = buildChanges();
  const canSubmit = changes.length > 0 && reason.trim().length >= 3;

  return (
    <Panel title="Новая заявка на изменение">
      <p className="dp-caption">
        Опубликованные записи не редактируются напрямую. Опишите изменение простыми словами — что и на какое
        значение поменять. Заявка пройдёт согласование и создаст новую версию.
      </p>

      {attributes.length === 0 ? (
        <p className="dp-field-hint">У записи пока нет атрибутов для изменения.</p>
      ) : (
        rows.map((row) => {
          const current = props.payload[row.attribute];
          const type = props.attributeType(row.attribute);
          const structured = isStructured(type);
          return (
            <div key={row.id} className="dp-filters dp-align-end">
              <Field label="Что меняем">
                <select value={row.attribute} onChange={(event) => updateRow(row.id, { attribute: event.target.value, newValue: "" })}>
                  {attributes.map((attribute) => (
                    <option key={attribute} value={attribute}>
                      {props.attributeLabel(attribute)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Текущее значение">
                <input value={formatValue(current, type)} readOnly aria-readonly="true" />
              </Field>
              <Field label="Новое значение *">
                {structured ? (
                  <p className="dp-field-hint">Составное значение меняется атомарно согласованным интеграционным потоком. Опубликованная модель не содержит вложенной схемы для безопасного редактора.</p>
                ) : (
                  <SchemaField
                    type={inferFieldType(current)}
                    value={row.newValue}
                    ariaLabel={`Новое значение для «${props.attributeLabel(row.attribute)}»`}
                    onChange={(value) => updateRow(row.id, { newValue: value })}
                  />
                )}
              </Field>
              <button
                type="button"
                className="dp-button secondary"
                aria-label="Убрать изменение"
                disabled={rows.length <= 1}
                onClick={() => removeRow(row.id)}
              >
                ×
              </button>
            </div>
          );
        })
      )}

      {attributes.length === 0 ? null : (
        <div className="dp-actions">
          <button type="button" className="dp-button secondary" onClick={addRow}>
            + Ещё изменение
          </button>
        </div>
      )}

      <ReasonField label="Причина изменения" value={reason} onChange={setReason} rows={3} />

      <details className="dp-tech">
        <summary>Технический режим (JSON Patch)</summary>
        <p className="dp-field-hint">Так изменение уходит в API. Редактировать вручную не нужно; составные значения не включаются без опубликованной вложенной схемы.</p>
      </details>

      <div className="dp-actions">
        <button type="button" className="dp-button" disabled={!canSubmit} onClick={handleSubmit}>
          Создать заявку
        </button>
      </div>
      <MutationStatus state={mutation.state} doneMessage="Заявка создана" />
    </Panel>
  );
}
