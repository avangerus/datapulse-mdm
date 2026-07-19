import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, ManualOverridePage } from "../../shared/api-types";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import { EmptyState, Field, MutationStatus, Panel, QueryView, ReasonField, TechnicalDetails } from "../../shared/ui/primitives";
import { SchemaField, inferFieldType } from "../../shared/ui/SchemaField";
import { formatDateTime, formatValue } from "../../shared/format";

export type OverridesPanelProps = Readonly<{
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
  /** Model-driven attribute label (S1 presentation contract), passed by the owning screen. */
  attributeLabel: (pathOrName: string) => string;
  onChanged?: () => void;
}>;

function parseOverrideValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function OverridesPanel(props: OverridesPanelProps) {
  const query = useApiQuery(
    () =>
      invoke<ManualOverridePage>("listManualOverrides", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
      }),
    [props.entityType, props.entityId],
  );

  const [releaseReason, setReleaseReason] = useState("");
  const releaseMutation = useApiMutation((overrideId: string) =>
    invoke<AcceptedCommand>("releaseManualOverride", mutationContext(), {
      params: { overrideId },
      body: { reason: releaseReason },
    }),
  );

  async function handleRelease(overrideId: string) {
    const ok = await releaseMutation.execute(overrideId);
    if (ok) {
      setReleaseReason("");
      query.reload();
      props.onChanged?.();
    }
  }

  const attributes = Object.keys(props.payload);
  const [attribute, setAttribute] = useState(attributes[0] ?? "");
  const [rawValue, setRawValue] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [overrideReason, setOverrideReason] = useState("");

  const setMutation = useApiMutation(() =>
    invoke<AcceptedCommand>("setManualOverride", mutationContext(), {
      params: { entityType: props.entityType, entityId: props.entityId },
      body: {
        attributePath: `/${attribute}`,
        value: parseOverrideValue(rawValue),
        reason: overrideReason,
        ...(validUntil === "" ? {} : { validUntil: new Date(validUntil).toISOString() }),
      },
    }),
  );

  async function handleSet() {
    const ok = await setMutation.execute();
    if (ok) {
      setAttribute(attributes[0] ?? "");
      setRawValue("");
      setValidUntil("");
      setOverrideReason("");
      query.reload();
      props.onChanged?.();
    }
  }

  const canRelease = releaseReason.trim().length >= 3;
  const canSet = attribute.trim().length > 0 && overrideReason.trim().length >= 3;

  return (
    <Panel title="Ручные фиксации значений">
      <QueryView state={query.state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState title="Зафиксированных значений нет" message="Ни одно значение атрибута не закреплено вручную." />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Атрибут</th>
                      <th>Значение</th>
                      <th>Кем зафиксировано</th>
                      <th>Причина</th>
                      <th>Когда</th>
                      <th>Действует до</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((item) => (
                      <tr key={item.overrideId}>
                        <td>{props.attributeLabel(item.attributePath)}</td>
                        <td>{formatValue(item.value)}</td>
                        <td>{item.lockedBy}</td>
                        <td>{item.reason}</td>
                        <td>{formatDateTime(item.lockedAt)}</td>
                        <td>{formatDateTime(item.validUntil)}</td>
                        <td>
                          <button
                            type="button"
                            className="dp-button danger"
                            disabled={!canRelease}
                            onClick={() => handleRelease(item.overrideId)}
                          >
                            Снять
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TechnicalDetails
                title="Технические сведения (ID фиксаций)"
                entries={page.items.map((item) => ({ label: item.attributePath, value: item.overrideId }))}
              />
            </>
          )
        }
      </QueryView>
      <ReasonField label="Причина снятия" value={releaseReason} onChange={setReleaseReason} />
      <MutationStatus state={releaseMutation.state} doneMessage="Фиксация снята" />

      <h3>Зафиксировать значение</h3>
      {attributes.length === 0 ? (
        <p className="dp-field-hint">У записи пока нет атрибутов для фиксации.</p>
      ) : (
        <div className="dp-filters">
          <Field label="Атрибут *">
            <select value={attribute} onChange={(event) => setAttribute(event.target.value)}>
              {attributes.map((key) => (
                <option key={key} value={key}>
                  {props.attributeLabel(key)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Значение">
            <SchemaField
              type={inferFieldType(props.payload[attribute])}
              value={rawValue}
              ariaLabel={`Значение для «${props.attributeLabel(attribute)}»`}
              onChange={setRawValue}
            />
          </Field>
          <Field label="Действует до">
            <input type="datetime-local" value={validUntil} onChange={(event) => setValidUntil(event.target.value)} />
          </Field>
        </div>
      )}
      <ReasonField value={overrideReason} onChange={setOverrideReason} />
      <div className="dp-actions">
        <button type="button" className="dp-button" disabled={!canSet} onClick={handleSet}>
          Зафиксировать
        </button>
      </div>
      <MutationStatus state={setMutation.state} doneMessage="Значение зафиксировано" />
    </Panel>
  );
}
