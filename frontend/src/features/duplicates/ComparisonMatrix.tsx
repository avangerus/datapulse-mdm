import type { SourceRecordPreview } from "../../shared/api-types";
import { Badge, EmptyState } from "../../shared/ui/primitives";
import { formatValue } from "../../shared/format";

export type ComparisonMatrixProps = Readonly<{
  left: SourceRecordPreview;
  right: SourceRecordPreview;
  /** Model-driven attribute label (S1 presentation contract), passed by the owning screen. */
  attributeLabel: (pathOrName: string) => string;
  attributeType: (pathOrName: string) => import("../../shared/api-types").PublishedAttribute["type"] | undefined;
}>;

function attributeKeys(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  attributeLabel: (name: string) => string,
): readonly string[] {
  const keys = new Set<string>([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).sort((a, b) => attributeLabel(a).localeCompare(attributeLabel(b), "ru"));
}

// Column comparison in business language: human attribute names, values from each record and a plain
// «совпадает / различие» verdict. Records are identified by their source system (the raw external id
// stays out of the main view). Feature names / weights / scores are shown separately in a technical block.
export function ComparisonMatrix(props: ComparisonMatrixProps) {
  const keys = attributeKeys(props.left.payload, props.right.payload, props.attributeLabel);

  if (keys.length === 0) {
    return <EmptyState message="Атрибуты не найдены" />;
  }

  return (
    <table className="dp-table">
      <thead>
        <tr>
          <th>Атрибут</th>
          <th>Запись из «{props.left.sourceSystem}»</th>
          <th>Запись из «{props.right.sourceSystem}»</th>
          <th>Сравнение</th>
        </tr>
      </thead>
      <tbody>
        {keys.map((key) => {
          const leftPresent = Object.prototype.hasOwnProperty.call(props.left.payload, key);
          const rightPresent = Object.prototype.hasOwnProperty.call(props.right.payload, key);
          const type = props.attributeType(key);
          const leftText = formatValue(props.left.payload[key], type);
          const rightText = formatValue(props.right.payload[key], type);

          const both = leftPresent && rightPresent;
          // A shared summary (for example, two objects with two fields) is not proof that the
          // structured source values match. Without a structured comparator in 1.0, preserve a
          // conservative "различие" instead of claiming equality from presentation text.
          const matches = both && (type === "object" || type === "collection" || type === "reference"
            ? Object.is(props.left.payload[key], props.right.payload[key])
            : leftText === rightText);
          const cellClass = !both ? "" : matches ? "dp-cell-match" : "dp-cell-conflict";
          const verdict = !both ? (
            <Badge tone="info">—</Badge>
          ) : matches ? (
            <Badge tone="ok">совпадает</Badge>
          ) : (
            <Badge tone="danger">различие</Badge>
          );

          return (
            <tr key={key}>
              <td>{props.attributeLabel(key)}</td>
              <td className={cellClass}>{leftPresent ? leftText : "—"}</td>
              <td className={cellClass}>{rightPresent ? rightText : "—"}</td>
              <td>{verdict}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
