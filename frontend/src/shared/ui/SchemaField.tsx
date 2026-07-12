// Schema-driven value editor: renders the control that fits the value's type instead of a raw text
// box. The type is inferred from the attribute's current value (the only type signal available without
// a model-schema API — richer metadata such as enums/patterns is deferred to P3-I2). All controls emit
// a string so the change flows unchanged into the existing JSON-patch / override APIs.

export type FieldType = "string" | "number" | "boolean" | "date" | "datetime";

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function inferFieldType(sample: unknown): FieldType {
  if (typeof sample === "number") return "number";
  if (typeof sample === "boolean") return "boolean";
  if (typeof sample === "string") {
    if (ISO_DATETIME.test(sample)) return "datetime";
    if (ISO_DATE.test(sample)) return "date";
  }
  return "string";
}

export function SchemaField(
  props: Readonly<{
    type: FieldType;
    value: string;
    onChange: (value: string) => void;
    ariaLabel: string;
    placeholder?: string;
  }>,
) {
  const common = { "aria-label": props.ariaLabel, value: props.value } as const;
  switch (props.type) {
    case "boolean":
      return (
        <select {...common} onChange={(event) => props.onChange(event.target.value)}>
          <option value="">—</option>
          <option value="true">Да</option>
          <option value="false">Нет</option>
        </select>
      );
    case "number":
      return (
        <input
          {...common}
          type="number"
          placeholder={props.placeholder}
          onChange={(event) => props.onChange(event.target.value)}
        />
      );
    case "date":
      return <input {...common} type="date" onChange={(event) => props.onChange(event.target.value)} />;
    case "datetime":
      return <input {...common} type="datetime-local" onChange={(event) => props.onChange(event.target.value)} />;
    default:
      return (
        <input
          {...common}
          type="text"
          placeholder={props.placeholder}
          onChange={(event) => props.onChange(event.target.value)}
        />
      );
  }
}
