import type { Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { MatchCase } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { Badge, EmptyState, Panel, QueryView, TechnicalDetails, statusTone } from "../../shared/ui/primitives";
import { formatDateTime, formatScore } from "../../shared/format";
import { ComparisonMatrix } from "./ComparisonMatrix";
import { MatchActions } from "./MatchActions";

export type DuplicateComparisonScreenProps = Readonly<{ route: Route }>;

export function DuplicateComparisonScreen(props: DuplicateComparisonScreenProps) {
  const matchCaseId = props.route.segments[1];

  if (matchCaseId === undefined) {
    return (
      <div>
        <EmptyState message="Не указано дело о дубликате" />
        <p>
          <a href="#/tasks">Вернуться к очереди задач</a>
        </p>
      </div>
    );
  }

  return <DuplicateComparisonScreenBody matchCaseId={matchCaseId} />;
}

type BodyProps = Readonly<{ matchCaseId: string }>;

function DuplicateComparisonScreenBody(props: BodyProps) {
  const query = useApiQuery(
    () => invoke<MatchCase>("getMatchCase", readContext(), { params: { matchCaseId: props.matchCaseId } }),
    [props.matchCaseId],
  );

  return (
    <div>
      <QueryView state={query.state}>
        {(matchCase) => (
          <>
            <Panel title="Дело о дубликате">
              <div className="dp-meta">
                <Badge tone={statusTone(matchCase.status)}>{label("matchCaseStatus", matchCase.status)}</Badge>{" "}
                <Badge tone={statusTone(matchCase.decision)}>{label("matchDecision", matchCase.decision)}</Badge>{" "}
                Итоговый балл совпадения: {formatScore(matchCase.score)} · Создано: {formatDateTime(matchCase.createdAt)}
              </div>
              <TechnicalDetails
                entries={[
                  { label: "matchCaseId", value: matchCase.matchCaseId },
                  { label: "left.sourceRecordId", value: matchCase.left.sourceRecordId },
                  { label: "right.sourceRecordId", value: matchCase.right.sourceRecordId },
                ]}
              />
            </Panel>

            <Panel title="Сравнение записей">
              <ComparisonMatrix left={matchCase.left} right={matchCase.right} />
            </Panel>

            <Panel title="Сработавшие правила">
              {matchCase.explanations.length === 0 ? (
                <EmptyState message="Правила не сработали" />
              ) : (
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Правило</th>
                      <th>Признак</th>
                      <th>Значение</th>
                      <th>Вклад</th>
                    </tr>
                  </thead>
                  <tbody>
                    {matchCase.explanations.map((explanation, index) => (
                      <tr key={`${explanation.ruleId}-${index}`}>
                        <td>{explanation.ruleId}</td>
                        <td>{explanation.feature}</td>
                        <td>{explanation.value}</td>
                        <td>{explanation.contribution}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>

            {matchCase.status === "open" ? (
              <MatchActions matchCaseId={props.matchCaseId} onDone={query.reload} />
            ) : null}
          </>
        )}
      </QueryView>
    </div>
  );
}
