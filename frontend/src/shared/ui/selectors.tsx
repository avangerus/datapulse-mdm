import { useEffect } from "react";
import { label } from "../i18n";
import { useModelCatalog } from "../model-presentation";

// Entity-type <select> populated from GET /models and grouped by DOMAIN (S1 presentation contract):
// each published model appears under its domain label («Закупки», «Оргструктура»…) with its plural
// label («Поставщики», «Должности»…). A legacy model without presentation shows honest raw codes
// (domain code / modelId) — never a hard-coded business dictionary. No модель id is ever hand-typed.
// When `autoSelect` is on (default) and no value is set yet, the first published model
// (or the first model) is chosen once the catalogue loads.
export function EntityTypeSelect(
  props: Readonly<{
    value: string;
    onChange: (value: string) => void;
    id?: string;
    includeAny?: boolean;
    autoSelect?: boolean;
    disabled?: boolean;
  }>,
) {
  const catalog = useModelCatalog();
  const autoSelect = props.autoSelect ?? true;

  useEffect(() => {
    if (!autoSelect || props.value !== "" || !catalog.ready) return;
    const published = catalog.items.find((model) => model.status === "published");
    const chosen = published ?? catalog.items[0];
    if (chosen !== undefined) props.onChange(chosen.modelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog.ready]);

  return (
    <select
      id={props.id}
      value={props.value}
      disabled={props.disabled === true || !catalog.ready}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {props.includeAny ? <option value="">любой</option> : props.value === "" ? <option value="">—</option> : null}
      {catalog.domainGroups().map((group) => (
        <optgroup key={group.domain} label={group.label}>
          {group.models.map((model) => (
            <option key={model.modelId} value={model.modelId}>
              {model.presentation?.pluralLabel ?? model.modelId}
              {model.status === "published" ? "" : ` (${label("modelStatus", model.status)})`}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

const LIFECYCLE_STATE_OPTIONS: readonly string[] = [
  "draft",
  "review",
  "approved",
  "published",
  "rejected",
  "archived",
  "active",
  "retired",
];

// Lifecycle-state filter as a labelled <select> (plus «любое»), replacing free text.
export function LifecycleStateSelect(
  props: Readonly<{ value: string; onChange: (value: string) => void; id?: string }>,
) {
  return (
    <select id={props.id} value={props.value} onChange={(event) => props.onChange(event.target.value)}>
      <option value="">любое</option>
      {LIFECYCLE_STATE_OPTIONS.map((state) => (
        <option key={state} value={state}>
          {label("lifecycleState", state)}
        </option>
      ))}
    </select>
  );
}

// Canonical FSM events the backend recognises for a lifecycle transition. Offered as a
// labelled <select> instead of a raw free-text field.
export const LIFECYCLE_EVENTS: readonly string[] = ["publish", "approve", "submit", "reject"];

export function LifecycleEventSelect(
  props: Readonly<{ value: string; onChange: (value: string) => void; id?: string }>,
) {
  return (
    <select id={props.id} value={props.value} onChange={(event) => props.onChange(event.target.value)}>
      {LIFECYCLE_EVENTS.map((event) => (
        <option key={event} value={event}>
          {label("lifecycleEvent", event)}
        </option>
      ))}
    </select>
  );
}
