import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { ChangeRequestPage, MatchCasePage, ModelPage } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import type { QueryState } from "../../shared/use-api";
import { Glossary, Panel } from "../../shared/ui/primitives";
import { formatDateTime, formatScore, humanActor } from "../../shared/format";

export type OverviewScreenProps = Readonly<{ route: Route }>;

function count(state: QueryState<{ items: readonly unknown[] }>): string {
  return state.kind === "ready" ? String(state.data.items.length) : "…";
}

export function OverviewScreen(_props: OverviewScreenProps) {
  const modelsQuery = useApiQuery(() => invoke<ModelPage>("listModels", readContext(), {}), []);
  const duplicatesQuery = useApiQuery(
    () => invoke<MatchCasePage>("listMatchCases", readContext(), { query: { status: "open", pageSize: 50 } }),
    [],
  );
  const changeRequestsQuery = useApiQuery(
    () =>
      invoke<ChangeRequestPage>("listChangeRequests", readContext(), {
        query: { status: "submitted", pageSize: 50 },
      }),
    [],
  );

  const openDuplicates = duplicatesQuery.state.kind === "ready" ? duplicatesQuery.state.data.items : [];
  const submittedRequests = changeRequestsQuery.state.kind === "ready" ? changeRequestsQuery.state.data.items : [];

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Рабочее место data steward</div>
          <h1>Поставщики</h1>
          <p>
            Контролируйте мастер-данные поставщиков, разбирайте спорные дубли и проводите изменения через
            согласование. Ниже — только реальные показатели из доступных API.
          </p>
        </div>
        <button className="dp-button" type="button" onClick={() => navigate("/entities")}>
          Найти поставщика
        </button>
      </div>

      <div className="dp-hero">
        <div className="dp-eyebrow">Что требует внимания</div>
        <h2>
          {count(duplicatesQuery.state)} дублей на разбор · {count(changeRequestsQuery.state)} заявок на согласование
        </h2>
        <p>
          Эти числа посчитаны по спискам, доступным вашей роли. Разберите дубли и согласуйте заявки — обычные
          записи система обрабатывает автоматически.
        </p>
        <div className="dp-hero-actions">
          <button className="dp-button" type="button" onClick={() => navigate("/duplicates")}>
            Разобрать дубли
          </button>
          <button className="dp-button secondary" type="button" onClick={() => navigate("/entities")}>
            Открыть мастер-данные
          </button>
        </div>
      </div>

      <div className="dp-metrics">
        <Metric value={count(modelsQuery.state)} label="Типы объектов (моделей)" />
        <Metric value={count(duplicatesQuery.state)} label="Дубли на разбор" note="кандидаты со статусом «открыто»" />
        <Metric value={count(changeRequestsQuery.state)} label="Заявки на согласовании" />
        <Metric value="—" label="Мастер-записи (всего)" note="итог по типу — на экране «Мастер-данные»" />
      </div>
      <p className="dp-caption">
        Общий итог по всему домену (число мастер-записей, проблем качества, загрузок и публикаций) не
        показывается там, где для него нет отдельного API — вместо выдуманного числа стоит «—».
      </p>

      <div className="dp-grid-2">
        <Panel title="Моя очередь: дубли">
          {openDuplicates.length === 0 ? (
            <p className="dp-caption">
              {duplicatesQuery.state.kind === "ready" ? "Открытых дублей нет." : "Загрузка…"}
            </p>
          ) : (
            <>
              {openDuplicates.slice(0, 5).map((item) => (
                <div key={item.matchCaseId} className="dp-task">
                  <span className="dp-task-icon warn" aria-hidden="true">
                    ≈
                  </span>
                  <div className="dp-task-main">
                    <b>Возможный дубль · балл совпадения {formatScore(item.score)}</b>
                    <small>
                      Тип: {item.entityType} · создан {formatDateTime(item.createdAt)}
                    </small>
                  </div>
                  <button
                    className="dp-button secondary"
                    type="button"
                    onClick={() => navigate(`/duplicates/${item.matchCaseId}`)}
                  >
                    Открыть
                  </button>
                </div>
              ))}
              <div className="dp-actions">
                <a className="dp-button secondary" href="#/duplicates">
                  Вся очередь дублей
                </a>
              </div>
            </>
          )}
        </Panel>

        <Panel title="Моя очередь: заявки">
          {submittedRequests.length === 0 ? (
            <p className="dp-caption">
              {changeRequestsQuery.state.kind === "ready" ? "Заявок на согласовании нет." : "Загрузка…"}
            </p>
          ) : (
            <>
              {submittedRequests.slice(0, 5).map((item) => (
                <div key={item.changeRequestId} className="dp-task">
                  <span className="dp-task-icon" aria-hidden="true">
                    ⇄
                  </span>
                  <div className="dp-task-main">
                    <b>{item.reason}</b>
                    <small>
                      Автор: {humanActor(item.requestedBy)} · создана {formatDateTime(item.createdAt)}
                    </small>
                  </div>
                  <button
                    className="dp-button secondary"
                    type="button"
                    onClick={() => navigate(`/change-requests/${item.changeRequestId}`)}
                  >
                    Открыть
                  </button>
                </div>
              ))}
              <div className="dp-actions">
                <a className="dp-button secondary" href="#/change-requests">
                  Все заявки
                </a>
              </div>
            </>
          )}
        </Panel>
      </div>

      <Glossary title="Что означают термины" />
    </div>
  );
}

function Metric(props: Readonly<{ value: string; label: string; note?: string }>) {
  return (
    <div className="dp-metric">
      <div className="dp-metric-value">{props.value}</div>
      <div className="dp-metric-label">{props.label}</div>
      {props.note === undefined ? null : <div className="dp-metric-note">{props.note}</div>}
    </div>
  );
}
