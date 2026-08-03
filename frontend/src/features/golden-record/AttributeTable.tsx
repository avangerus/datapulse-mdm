import type { AttributeProvenance } from "../../shared/api-types";
import { Badge, EmptyState, TechnicalDetails } from "../../shared/ui/primitives";
import { confidenceLabel, selectionRuleLabel } from "../../shared/i18n";
import { formatDateTime, formatPercent, formatValue } from "../../shared/format";

export type AttributeTableProps = Readonly<{
  provenance: readonly AttributeProvenance[];
  payload: Record<string, unknown>;
  /** Model-driven attribute label (S1 presentation contract), passed by the owning screen. */
  attributeLabel: (pathOrName: string) => string;
  /** Declared published-model type; absent only for an unknown attribute/model. */
  attributeType: (pathOrName: string) => import("../../shared/api-types").PublishedAttribute["type"] | undefined;
}>;

function sourceText(entry: AttributeProvenance): string {
  if (entry.sourceSystem === undefined || entry.sourceSystem === "") return "—";
  return entry.sourceExternalId === undefined || entry.sourceExternalId === ""
    ? entry.sourceSystem
    : `${entry.sourceSystem} · ${entry.sourceExternalId}`;
}

// Golden attributes in business language: human attribute name, chosen value, WHERE it came from
// (source system + source record), a plain-language selection rule and a plain-word confidence.
// Raw attribute paths, rule ids, version UUIDs and exact percentages live only in the technical block.
export function AttributeTable(props: AttributeTableProps) {
  if (props.provenance.length === 0) {
    return <EmptyState title="Атрибутов нет" message="Для этой мастер-записи ещё не рассчитаны атрибуты." />;
  }

  return (
    <>
      <div className="dp-table-scroll">
        <table className="dp-table">
          <thead>
            <tr>
              <th>Атрибут</th>
              <th>Значение</th>
              <th>Источник</th>
              <th>Правило выбора</th>
              <th>Достоверность</th>
            </tr>
          </thead>
          <tbody>
            {props.provenance.map((entry) => {
              const pathKey = entry.attributePath.startsWith("/")
                ? entry.attributePath.slice(1)
                : entry.attributePath;
              const value = entry.selectedValue ?? props.payload[pathKey];
              return (
                <tr key={`${entry.attributePath}-${entry.sourceRecordVersionId}`}>
                  <td>{props.attributeLabel(entry.attributePath)}</td>
                  <td>
                    <b>{formatValue(value, props.attributeType(entry.attributePath))}</b>
                  </td>
                  <td>
                    <span className="dp-source-chip">
                      <i className="dp-source-dot" aria-hidden="true" />
                      {sourceText(entry)}
                    </span>
                  </td>
                  <td>
                    {selectionRuleLabel(entry.selectionRuleId, entry.manualOverride)}
                    {entry.manualOverride === true ? (
                      <>
                        {" "}
                        <Badge tone="warn">вручную</Badge>
                      </>
                    ) : null}
                  </td>
                  <td>{confidenceLabel(entry.confidence)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <TechnicalDetails
        title="Технические сведения (пути, правила, источники значений)"
        entries={props.provenance.flatMap((entry) => [
          { label: `Путь · ${props.attributeLabel(entry.attributePath)}`, value: entry.attributePath },
          { label: `Правило · ${props.attributeLabel(entry.attributePath)}`, value: entry.selectionRuleId },
          { label: `Достоверность · ${props.attributeLabel(entry.attributePath)}`, value: formatPercent(entry.confidence) },
          { label: `Версия источника · ${props.attributeLabel(entry.attributePath)}`, value: entry.sourceRecordVersionId },
          { label: `Выбрано · ${props.attributeLabel(entry.attributePath)}`, value: formatDateTime(entry.selectedAt) },
        ])}
      />
    </>
  );
}
