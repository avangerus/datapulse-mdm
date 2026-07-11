import { Fragment } from "react";
import type { Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import { sessionIdentity } from "../../platform/session";
import type { ChangeRequestPage, MatchCasePage, ModelPage } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { right } from "../../shared/i18n";
import { Badge, EmptyState, Glossary, Panel, QueryView, TechnicalDetails } from "../../shared/ui/primitives";

export type OverviewScreenProps = Readonly<{ route: Route }>;

type FlowStep = Readonly<{ name: string; hint: string }>;

const FLOW: readonly FlowStep[] = [
  { name: "Источник", hint: "внешняя система, из которой пришли данные" },
  { name: "Загрузка", hint: "запись из источника попадает в систему" },
  { name: "Сопоставление", hint: "поиск записей об одной сущности" },
  { name: "Мастер-запись", hint: "объединённое доверенное представление" },
  { name: "Проверка качества", hint: "выявление проблем в данных" },
  { name: "Согласование", hint: "заявки на изменение проходят проверку" },
  { name: "Публикация", hint: "мастер-запись становится опубликованной" },
];

type NextAction = Readonly<{ href: string; label: string; hint: string }>;

const NEXT_ACTIONS: readonly NextAction[] = [
  { href: "#/ingestion", label: "Загрузить данные", hint: "добавить записи из источника" },
  { href: "#/entities", label: "Открыть мастер-записи", hint: "просмотреть доверенные записи" },
  { href: "#/duplicates", label: "Разобрать дубликаты", hint: "решить кандидаты в дубликаты" },
  { href: "#/tasks", label: "Проверить задачи", hint: "действия, требующие внимания" },
];

export function OverviewScreen(_props: OverviewScreenProps) {
  const identity = sessionIdentity();

  const modelsQuery = useApiQuery(() => invoke<ModelPage>("listModels", readContext(), {}), []);
  const changeRequestsQuery = useApiQuery(
    () => invoke<ChangeRequestPage>("listChangeRequests", readContext(), { query: { status: "submitted", pageSize: 50 } }),
    [],
  );
  const matchCasesQuery = useApiQuery(
    () => invoke<MatchCasePage>("listMatchCases", readContext(), { query: { status: "open", pageSize: 50 } }),
    [],
  );

  return (
    <div>
      <Panel title="Обзор">
        <p>
          DataPulse объединяет данные об одной сущности из разных систем-источников в единую доверенную
          мастер-запись и проводит изменения через согласование.
        </p>
      </Panel>

      <Panel title="Как устроен путь данных">
        <div className="dp-flow">
          {FLOW.map((step, index) => (
            <Fragment key={step.name}>
              <div className="dp-flow-step" title={step.hint}>
                <div className="dp-flow-name">{step.name}</div>
                <div className="dp-flow-hint">{step.hint}</div>
              </div>
              {index < FLOW.length - 1 ? (
                <div className="dp-flow-arrow" aria-hidden="true">
                  →
                </div>
              ) : null}
            </Fragment>
          ))}
        </div>
      </Panel>

      <Panel title="Состояние системы">
        <dl className="dp-kv">
          <dt>Пользователь</dt>
          <dd>{identity === undefined ? "—" : identity.displayName}</dd>
          <dt>Права доступа</dt>
          <dd>
            {identity === undefined || identity.scopes.length === 0
              ? "—"
              : identity.scopes.map((scope) => (
                  <Badge key={scope} tone="info">
                    {right(scope)}
                  </Badge>
                ))}
          </dd>
          <dt>Доступ к данным (API)</dt>
          <dd>
            {modelsQuery.state.kind === "ready" ? (
              <Badge tone="ok">Система доступна</Badge>
            ) : modelsQuery.state.kind === "error" ? (
              <Badge tone="danger">Нет ответа</Badge>
            ) : (
              <Badge tone="warn">Проверка…</Badge>
            )}
          </dd>
        </dl>
        {identity === undefined ? null : (
          <TechnicalDetails
            entries={[
              { label: "subject (sub)", value: identity.subject },
              { label: "scope", value: identity.scopes.join(" ") },
              ...(identity.username === "" ? [] : [{ label: "preferred_username", value: identity.username }]),
            ]}
          />
        )}
      </Panel>

      <Panel title="Показатели">
        <p className="dp-caption">
          Показатели вычисляются из доступных списков. Точный итог по всему арендатору не показывается там, где
          для него нет отдельного API.
        </p>
        <div className="dp-metrics">
          <Metric
            value={modelsQuery.state.kind === "ready" ? String(modelsQuery.state.data.items.length) : "…"}
            label="Типы сущностей (моделей)"
            note={
              modelsQuery.state.kind === "ready" && modelsQuery.state.data.nextPageToken !== undefined
                ? "показана первая страница, есть ещё"
                : undefined
            }
          />
          <Metric
            value={
              changeRequestsQuery.state.kind === "ready"
                ? String(changeRequestsQuery.state.data.items.length)
                : "…"
            }
            label="Заявки на согласовании"
            note={
              changeRequestsQuery.state.kind === "ready" &&
              changeRequestsQuery.state.data.nextPageToken !== undefined
                ? "на первой странице, есть ещё"
                : undefined
            }
          />
          <Metric
            value={
              matchCasesQuery.state.kind === "ready" ? String(matchCasesQuery.state.data.items.length) : "…"
            }
            label="Дубликаты на разбор"
            note={
              matchCasesQuery.state.kind === "ready" && matchCasesQuery.state.data.nextPageToken !== undefined
                ? "на первой странице, есть ещё"
                : undefined
            }
          />
          <Metric value="—" label="Мастер-записи (всего)" note="общий итог доступен по типу на экране «Мастер-записи»" />
          <Metric value="—" label="Проблемы качества (всего)" note="недоступно без отдельного API" />
          <Metric value="—" label="Источники" note="недоступно без отдельного API" />
          <Metric value="—" label="Партии загрузки" note="недоступно без отдельного API" />
        </div>
      </Panel>

      <Panel title="Что делать дальше">
        <div className="dp-metrics">
          {NEXT_ACTIONS.map((action) => (
            <a key={action.href} className="dp-metric" href={action.href} style={{ display: "block" }}>
              <div className="dp-metric-value" style={{ fontSize: 16 }}>
                {action.label}
              </div>
              <div className="dp-metric-note">{action.hint}</div>
            </a>
          ))}
        </div>
      </Panel>

      <Glossary />

      <QueryView state={modelsQuery.state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="Пока нет ни одной модели"
              message="Типы сущностей задаются моделями. Без опубликованной модели загрузка данных невозможна."
              hint="Модели публикуются администратором домена данных."
            />
          ) : null
        }
      </QueryView>
    </div>
  );
}

function Metric(props: Readonly<{ value: string; label: string; note?: string | undefined }>) {
  return (
    <div className="dp-metric">
      <div className="dp-metric-value">{props.value}</div>
      <div className="dp-metric-label">{props.label}</div>
      {props.note === undefined ? null : <div className="dp-metric-note">{props.note}</div>}
    </div>
  );
}
