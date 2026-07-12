import { useEffect } from "react";
import { useModels } from "../use-models";
import { entityTypeLabel, label } from "../i18n";

// Entity-type <select> populated from GET /models. No модель id is ever hand-typed.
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
  const { state } = useModels();
  const models = state.kind === "ready" ? state.data.items : [];
  const autoSelect = props.autoSelect ?? true;

  useEffect(() => {
    if (!autoSelect || props.value !== "" || state.kind !== "ready") return;
    const published = models.find((model) => model.status === "published");
    const chosen = published ?? models[0];
    if (chosen !== undefined) props.onChange(chosen.modelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.kind]);

  return (
    <select
      id={props.id}
      value={props.value}
      disabled={props.disabled === true || state.kind === "loading"}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {props.includeAny ? <option value="">любой</option> : props.value === "" ? <option value="">—</option> : null}
      {models.map((model) => (
        <option key={model.modelId} value={model.modelId}>
          {entityTypeLabel(model.modelId)}
          {model.status === "published" ? "" : ` (${label("modelStatus", model.status)})`}
        </option>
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
