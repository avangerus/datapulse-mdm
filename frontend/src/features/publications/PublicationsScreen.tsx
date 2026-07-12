import type { Route } from "../../platform/router";
import { EmptyState, Panel } from "../../shared/ui/primitives";

export type PublicationsScreenProps = Readonly<{ route: Route }>;

// Publications distribute published master records to downstream consumers. This section is not
// part of the main steward navigation yet — it is deferred to a later iteration. The route stays
// reachable for deep links, but shows a neutral placeholder (no invented consumers or SLA figures).
export function PublicationsScreen(_props: PublicationsScreenProps) {
  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Распространение</div>
          <h1>Публикации</h1>
          <p>Раздел распространения мастер-записей потребителям появится в следующей итерации.</p>
        </div>
      </div>

      <Panel>
        <EmptyState
          title="Раздел в разработке"
          message="Публикация мастер-записи выполняется в её карточке — на вкладках жизненного цикла и заявок."
          hint="Распространение по потребителям будет добавлено позже."
        />
      </Panel>
    </div>
  );
}
