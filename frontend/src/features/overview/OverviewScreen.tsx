import type { Route } from "../../platform/router";
import { navigate } from "../../platform/router";
import { invoke } from "../../platform/http";
import { canConfigureSources, readContext } from "../../platform/session";
import type { ChangeRequestPage, MatchCasePage } from "../../shared/api-types";
import { loadCatalogue } from "../../shared/use-models";
import { useApiQuery } from "../../shared/use-api";
import type { QueryState } from "../../shared/use-api";
import { Panel } from "../../shared/ui/primitives";
import { useModelCatalog } from "../../shared/model-presentation";
import { formatDateTime, formatScore, humanActor } from "../../shared/format";

export type OverviewScreenProps = Readonly<{ route: Route }>;

// A page is not a total. These tiles used to print the length of ONE page, so on a large tenant the
// first thing a steward saw was a number that was simply wrong (50 duplicates where 549 were open)
// and that got wronger as the corpus grew. When the server says another page follows, the count is
// shown as "50+" — honest about being a lower bound instead of quietly claiming to be the total.
// What such a tile should ultimately show is a product decision for UAT-1; being wrong is not.
function count(state: QueryState<{ items: readonly unknown[]; nextPageToken?: string }>): string {
  if (state.kind !== "ready") return "…";
  const shown = state.data.items.length;
  return state.data.nextPageToken === undefined ? String(shown) : `${shown}+`;
}

export function OverviewScreen(props: OverviewScreenProps) {
  const catalog = useModelCatalog();
  const modelsQuery = useApiQuery(() => loadCatalogue(), []);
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
          <div className="dp-eyebrow">Рабочее место ответственного за данные</div>
          <h1>Корпоративные мастер-данные</h1>
          <p>
            Контролируйте эталонные записи всех подключённых доменов, разбирайте спорные дубли и проводите
            изменения через согласование.
          </p>
        </div>
        <button className="dp-button" type="button" onClick={() => navigate("/entities")}>
          Найти запись
        </button>
      </div>

      {props.route.query["notice"] === undefined ? null : (
        <div className="dp-scope-chip" role="status">
          {props.route.query["notice"]}
        </div>
      )}

      {canConfigureSources() ? (
        <div className="dp-scope-chip">
          <span>
            Вы отвечаете за <b>настройку данных</b>: подключение источников, сопоставление полей и загрузку.
          </span>
          <button className="dp-button" type="button" onClick={() => navigate("/onboarding")}>
            Перейти к настройке данных
          </button>
        </div>
      ) : null}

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
        <Metric value={count(duplicatesQuery.state)} label="Дубли на разбор" note="кандидаты со статусом «открыто»" />
        <Metric value={count(changeRequestsQuery.state)} label="Заявки на согласовании" />
        <Metric value={count(modelsQuery.state)} label="Типы объектов" />
      </div>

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
                      Тип: {catalog.typeLabel(item.entityType)} · создан {formatDateTime(item.createdAt)}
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
