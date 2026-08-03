import { useState } from "react";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { EntityVersionPage, GoldenRecord } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { useEntityPresentation } from "../../shared/model-presentation";
import { Badge, EmptyState, Panel, QueryView, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatPercent, formatValue } from "../../shared/format";

export type HistoryPanelProps = Readonly<{
  entityType: string;
  entityId: string;
}>;

export function HistoryPanel(props: HistoryPanelProps) {
  const presentation = useEntityPresentation(props.entityType);
  const { state } = useApiQuery(
    () =>
      invoke<EntityVersionPage>("listEntityVersions", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
      }),
    [props.entityType, props.entityId],
  );

  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(undefined);

  const detail = useApiQuery<GoldenRecord | undefined>(async () => {
    if (selectedVersion === undefined) return undefined;
    return invoke<GoldenRecord>("getEntityVersion", readContext(), {
      params: { entityType: props.entityType, entityId: props.entityId, version: String(selectedVersion) },
    });
  }, [props.entityType, props.entityId, selectedVersion]);

  return (
    <Panel title="История версий">
      <QueryView state={state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState message="Версии не найдены" />
          ) : (
            <table className="dp-table">
              <thead>
                <tr>
                  <th scope="col">Версия</th>
                  <th scope="col">Статус</th>
                  <th scope="col">ЖЦ</th>
                  <th scope="col">Качество</th>
                  <th scope="col">Рассчитана</th>
                  <th scope="col">Опубликована</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr
                    key={item.version}
                    className="clickable"
                    onClick={() => setSelectedVersion(item.version)}
                  >
                    <td>{item.version}</td>
                    <td>
                      <Badge tone={statusTone(item.status)}>{label("versionStatus", item.status)}</Badge>
                    </td>
                    <td>{label("lifecycleState", item.lifecycleState)}</td>
                    <td>{formatPercent(item.qualityScore)}</td>
                    <td>{formatDateTime(item.calculatedAt)}</td>
                    <td>{formatDateTime(item.publishedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </QueryView>
      {selectedVersion === undefined ? null : (
        <QueryView state={detail.state}>
          {(data) => {
            if (data === undefined) return null;
            const attributes = Object.entries(data.payload);
            return (
              <Panel title={`Значения версии ${selectedVersion}`}>
                {attributes.length === 0 ? (
                  <EmptyState message="Значения не заполнены" />
                ) : (
                  <div className="dp-table-scroll">
                    <table className="dp-table">
                      <thead>
                        <tr>
                          <th scope="col">Атрибут</th>
                          <th scope="col">Значение</th>
                        </tr>
                      </thead>
                      <tbody>
                        {attributes.map(([attribute, value]) => (
                          <tr key={attribute}>
                            <td>{presentation.attributeLabel(attribute)}</td>
                            <td>{formatValue(value, presentation.attributeType(attribute))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            );
          }}
        </QueryView>
      )}
    </Panel>
  );
}
