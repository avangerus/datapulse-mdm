import { invoke } from "../../platform/http";
import { mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, EntityMembershipPage } from "../../shared/api-types";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { EmptyState, MutationStatus, Panel, QueryView, TechnicalDetails } from "../../shared/ui/primitives";
import { formatDateTime } from "../../shared/format";

export type SourcesPanelProps = Readonly<{
  entityType: string;
  entityId: string;
  onChanged: () => void;
}>;

export function SourcesPanel(props: SourcesPanelProps) {
  const { state, reload } = useApiQuery(
    () =>
      invoke<EntityMembershipPage>("listEntitySources", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
        query: { includeRemoved: true },
      }),
    [props.entityType, props.entityId],
  );

  const mutation = useApiMutation((sourceRecordId: string) =>
    invoke<AcceptedCommand>("unmergeEntity", mutationContext(), {
      params: { entityType: props.entityType, entityId: props.entityId },
      body: { sourceRecordIds: [sourceRecordId], reason: "Отделено ответственным за данные из карточки" },
    }),
  );

  async function handleUnmerge(sourceRecordId: string) {
    const ok = await mutation.execute(sourceRecordId);
    if (ok) {
      reload();
      props.onChanged();
    }
  }

  return (
    <Panel title="Источники">
      <QueryView state={state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="Источников нет"
              message="К этой мастер-записи ещё не привязаны записи из источников."
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Система</th>
                      <th>Тип</th>
                      <th>Внешний ID</th>
                      <th>Тип связи</th>
                      <th>Добавлено</th>
                      <th>Удалено</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((item) => (
                      <tr key={item.sourceRecordId}>
                        <td>{item.sourceSystem}</td>
                        <td>{item.sourceEntityType}</td>
                        <td>{item.externalId}</td>
                        <td>{label("membershipType", item.membershipType)}</td>
                        <td>{formatDateTime(item.addedAt)}</td>
                        <td>{formatDateTime(item.removedAt)}</td>
                        <td>
                          {item.removedAt === undefined ? (
                            <button
                              type="button"
                              className="dp-button danger"
                              onClick={() => handleUnmerge(item.sourceRecordId)}
                            >
                              Отделить
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <TechnicalDetails
                title="Технические сведения (ID записей-источников)"
                entries={page.items.map((item) => ({ label: item.externalId, value: item.sourceRecordId }))}
              />
            </>
          )
        }
      </QueryView>
      <MutationStatus state={mutation.state} doneMessage="Источник отделён" />
    </Panel>
  );
}
