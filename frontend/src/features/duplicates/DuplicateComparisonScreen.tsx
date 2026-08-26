import type { Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { readContext } from "../../platform/session";
import type { MatchCase, MatchExplanation, SourceRecordPreview } from "../../shared/api-types";
import { useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import { useEntityPresentation } from "../../shared/model-presentation";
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
          <a href="#/duplicates">Вернуться к очереди дублей</a>
        </p>
      </div>
    );
  }

  return <DuplicateComparisonScreenBody matchCaseId={matchCaseId} />;
}

// Derive the feature's attribute from its rule id ("taxIdExact" -> "taxId", "legalNameSimilarity" ->
// "legalName") so the explanation can name the business field rather than the raw feature id.
function featureAttribute(ruleId: string): string {
  return ruleId.replace(/(Exact|Similarity|Conflict|Match|Score)$/u, "");
}

type Reason = Readonly<{ text: string; tone: "ok" | "warn" | "danger" }>;

// Turn matcher explanations into plain-language reasons («<attribute label> совпадает / похоже на 91% /
// различается») using the MODEL's attribute labels. Policy and rule versions are shown as a short
// caption, not as raw ids. Feature weights and fractional scores go to the technical block.
function naturalReasons(
  explanations: readonly MatchExplanation[],
  attributeLabel: (name: string) => string,
): readonly { reason: Reason; policy: string }[] {
  return explanations.map((explanation) => {
    const attribute = attributeLabel(featureAttribute(explanation.ruleId));
    const reason: Reason = (() => {
      switch (explanation.feature) {
        case "exact":
          return explanation.value >= 1
            ? { text: `${attribute} совпадает`, tone: "ok" as const }
            : { text: `${attribute} различается`, tone: "warn" as const };
        case "similarity":
          return { text: `${attribute} похоже на ${Math.round(explanation.value * 100)}%`, tone: "ok" as const };
        case "conflict":
          return explanation.value > 0
            ? { text: `${attribute} различается — это конфликт`, tone: "danger" as const }
            : { text: `${attribute} без конфликта`, tone: "ok" as const };
        default:
          return { text: `${attribute}: совпадение учтено`, tone: "ok" as const };
      }
    })();
    const policy = explanation.policyVersion === undefined
      ? ""
      : `Политика ${explanation.policyVersion} · правило ${explanation.ruleId} v${explanation.ruleVersion ?? 1}`;
    return { reason, policy };
  });
}

// Business attributes that differ between the two records — «что именно изменится / будет выбрано».
function differingAttributes(
  left: SourceRecordPreview,
  right: SourceRecordPreview,
  attributeLabel: (name: string) => string,
): readonly string[] {
  const keys = new Set<string>([...Object.keys(left.payload), ...Object.keys(right.payload)]);
  const result: string[] = [];
  for (const key of keys) {
    const l = left.payload[key];
    const r = right.payload[key];
    if (JSON.stringify(l ?? null) !== JSON.stringify(r ?? null)) result.push(attributeLabel(key));
  }
  return result.sort((a, b) => a.localeCompare(b, "ru"));
}

type BodyProps = Readonly<{ matchCaseId: string }>;

function DuplicateComparisonScreenBody(props: BodyProps) {
  const query = useApiQuery(
    () => invoke<MatchCase>("getMatchCase", readContext(), { params: { matchCaseId: props.matchCaseId } }),
    [props.matchCaseId],
  );

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Проверка дублей</div>
          <h1>Разбор возможного дубля</h1>
          <p>Система нашла две записи, похожие на одну и ту же сущность. Решите, объединять их или нет.</p>
        </div>
      </div>

      <QueryView state={query.state}>
        {(matchCase) => <MatchCaseView matchCase={matchCase} matchCaseId={props.matchCaseId} onDone={query.reload} />}
      </QueryView>
    </div>
  );
}

// Ready-state body as its own component so the model presentation hook (labels for the matched
// entity type) can load once the match case is known.
function MatchCaseView(props: Readonly<{ matchCase: MatchCase; matchCaseId: string; onDone: () => void }>) {
  const matchCase = props.matchCase;
  const presentation = useEntityPresentation(matchCase.entityType);
  const reasons = naturalReasons(matchCase.explanations, presentation.attributeLabel);
  const differing = differingAttributes(matchCase.left, matchCase.right, presentation.attributeLabel);
  return (
    <>
              <Panel title="Дело о дубликате">
                <div className="dp-meta">
                  <Badge tone={statusTone(matchCase.status)}>{label("matchCaseStatus", matchCase.status)}</Badge>{" "}
                  <Badge tone={statusTone(matchCase.decision)}>{label("matchDecision", matchCase.decision)}</Badge>{" "}
                  Тип: {presentation.singular} · Создано: {formatDateTime(matchCase.createdAt)}
                </div>
                <TechnicalDetails
                  entries={[
                    { label: "matchCaseId", value: matchCase.matchCaseId },
                    { label: "Итоговый балл совпадения", value: formatScore(matchCase.score) },
                    { label: "left.sourceRecordId", value: matchCase.left.sourceRecordId },
                    { label: "right.sourceRecordId", value: matchCase.right.sourceRecordId },
                  ]}
                />
              </Panel>

              <Panel title="Почему записи считаются дублями">
                {reasons.length === 0 ? (
                  <EmptyState message="Пояснений нет" />
                ) : (
                  <ul className="dp-reasons">
                    {reasons.map(({ reason, policy }, index) => (
                      <li key={index}>
                        <Badge tone={reason.tone}>{reason.tone === "danger" ? "конфликт" : reason.tone === "warn" ? "отличие" : "сходство"}</Badge>{" "}
                        {reason.text}
                        {policy === "" ? null : <span className="dp-caption"> · {policy}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>

              <Panel title="Сравнение записей">
                <ComparisonMatrix
                  left={matchCase.left}
                  right={matchCase.right}
                  attributeLabel={presentation.attributeLabel}
                  attributeType={presentation.attributeType}
                />
              </Panel>

              <Panel title="Если объединить">
                <p className="dp-caption">
                  Записи войдут в один кластер, а эталонная запись будет пересчитана. Исходные записи сохранятся,
                  их можно будет разъединить. Значения, которые различаются, система выберет по правилам отбора.
                </p>
                {differing.length === 0 ? (
                  <p className="dp-caption">Значения записей совпадают — объединение не изменит эталонную запись.</p>
                ) : (
                  <div className="dp-meta">
                    Могут измениться значения: <b>{differing.join(", ")}</b>.
                  </div>
                )}
                <TechnicalDetails
                  title="Технические сведения (сработавшие правила и веса)"
                  entries={matchCase.explanations.map((explanation) => ({
                    label: explanation.ruleId,
                    value: `признак ${explanation.feature}, значение ${explanation.value}, вклад ${explanation.contribution}`,
                  }))}
                />
              </Panel>

              {matchCase.status === "open" ? (
                <MatchActions matchCaseId={props.matchCaseId} onDone={props.onDone} />
              ) : null}
    </>
  );
}
