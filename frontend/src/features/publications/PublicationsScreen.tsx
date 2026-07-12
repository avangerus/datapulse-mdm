import type { Route } from "../../platform/router";
import { EmptyState, Panel } from "../../shared/ui/primitives";

export type PublicationsScreenProps = Readonly<{ route: Route }>;

// Publications distribute published master records to downstream consumers (procurement,
// ERP, analytics). The current build has no delivery/publications read API, so this screen
// honestly states that instead of showing invented consumers or SLA figures.
export function PublicationsScreen(_props: PublicationsScreenProps) {
  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Распространение</div>
          <h1>Публикации</h1>
          <p>
            Публикации доставляют опубликованные мастер-записи потребителям: закупочной системе, ERP,
            аналитике. Каждый потребитель получает нужную проекцию одной мастер-записи.
          </p>
        </div>
      </div>

      <Panel>
        <EmptyState
          title="Данных о публикациях пока нет"
          message="В текущей сборке нет отдельного API публикаций и потребителей, поэтому реальный список здесь не показывается."
          hint="Это честная пометка об отсутствии API, а не пустой результат. Публикация мастер-записи выполняется в её карточке (жизненный цикл и заявки); распространение по потребителям появится после добавления delivery-API."
        />
      </Panel>
    </div>
  );
}
