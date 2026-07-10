import type { AttributeProvenance } from "../../shared/api-types";
import { Badge, EmptyState } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, formatValue, shortId } from "../../shared/format";

export type AttributeTableProps = Readonly<{
  provenance: readonly AttributeProvenance[];
  payload: Record<string, unknown>;
}>;

export function AttributeTable(props: AttributeTableProps) {
  if (props.provenance.length === 0) {
    return <EmptyState message="Атрибуты не найдены" />;
  }

  return (
    <table className="dp-table">
      <thead>
        <tr>
          <th>Атрибут</th>
          <th>Значение</th>
          <th>Правило</th>
          <th>Достоверность</th>
          <th>Ручное</th>
          <th>Источник</th>
          <th>Когда</th>
        </tr>
      </thead>
      <tbody>
        {props.provenance.map((entry) => {
          const pathKey = entry.attributePath.startsWith("/") ? entry.attributePath.slice(1) : entry.attributePath;
          const fallbackValue = props.payload[pathKey];
          const value = entry.selectedValue ?? fallbackValue;
          return (
            <tr key={`${entry.attributePath}-${entry.sourceRecordVersionId}`}>
              <td>{entry.attributePath}</td>
              <td>{formatValue(value)}</td>
              <td>{entry.selectionRuleId}</td>
              <td>{formatPercent(entry.confidence)}</td>
              <td>{entry.manualOverride === true ? <Badge tone="warn">ручное</Badge> : "—"}</td>
              <td>{shortId(entry.sourceRecordVersionId)}</td>
              <td>{formatDateTime(entry.selectedAt)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
