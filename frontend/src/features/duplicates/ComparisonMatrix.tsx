import type { SourceRecordPreview } from "../../shared/api-types";
import { Badge, EmptyState } from "../../shared/ui/primitives";
import { formatValue } from "../../shared/format";

export type ComparisonMatrixProps = Readonly<{
  left: SourceRecordPreview;
  right: SourceRecordPreview;
}>;

function attributeKeys(left: Record<string, unknown>, right: Record<string, unknown>): readonly string[] {
  const keys = new Set<string>([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).sort((a, b) => a.localeCompare(b));
}

export function ComparisonMatrix(props: ComparisonMatrixProps) {
  const keys = attributeKeys(props.left.payload, props.right.payload);

  if (keys.length === 0) {
    return <EmptyState message="Атрибуты не найдены" />;
  }

  return (
    <table className="dp-table">
      <thead>
        <tr>
          <th>Атрибут</th>
          <th>
            Левая запись ({props.left.sourceSystem} · {props.left.externalId})
          </th>
          <th>
            Правая запись ({props.right.sourceSystem} · {props.right.externalId})
          </th>
          <th>Совпадение</th>
        </tr>
      </thead>
      <tbody>
        {keys.map((key) => {
          const leftPresent = Object.prototype.hasOwnProperty.call(props.left.payload, key);
          const rightPresent = Object.prototype.hasOwnProperty.call(props.right.payload, key);
          const leftValue = props.left.payload[key];
          const rightValue = props.right.payload[key];
          const leftText = formatValue(leftValue);
          const rightText = formatValue(rightValue);

          const matchBadge =
            !leftPresent || !rightPresent ? (
              <Badge tone="info">—</Badge>
            ) : leftText === rightText ? (
              <Badge tone="ok">совпадает</Badge>
            ) : (
              <Badge tone="danger">различие</Badge>
            );

          return (
            <tr key={key}>
              <td>{key}</td>
              <td>{leftPresent ? leftText : "—"}</td>
              <td>{rightPresent ? rightText : "—"}</td>
              <td>{matchBadge}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
