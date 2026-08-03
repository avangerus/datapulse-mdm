import { useState } from "react";
import { invoke } from "../../platform/http";
import { mutationContext, readContext } from "../../platform/session";
import type { AcceptedCommand, QualityIssueStatus, QualityIssuePage } from "../../shared/api-types";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import { label } from "../../shared/i18n";
import {
  Badge,
  EmptyState,
  Field,
  MutationStatus,
  Panel,
  QueryView,
  ReasonField,
  TechnicalDetails,
  statusTone,
} from "../../shared/ui/primitives";
import { formatDateTime, formatValue } from "../../shared/format";

export type QualityPanelProps = Readonly<{
  entityType: string;
  entityId: string;
  /** Model-driven attribute label (S1 presentation contract), passed by the owning screen. */
  attributeLabel: (pathOrName: string) => string;
  attributeType: (pathOrName: string) => import("../../shared/api-types").PublishedAttribute["type"] | undefined;
  onChanged?: () => void;
}>;

type FilterOption = Readonly<{ value: "" | QualityIssueStatus; label: string }>;

const FILTER_OPTIONS: readonly FilterOption[] = [
  { value: "", label: "Все" },
  { value: "open", label: "Открытые" },
  { value: "acknowledged", label: "Принятые" },
  { value: "waived", label: "Исключения" },
  { value: "fixed", label: "Исправленные" },
  { value: "obsolete", label: "Устаревшие" },
];

type ResolvableStatus = "acknowledged" | "waived" | "fixed";

const ACTION_LABELS: Record<ResolvableStatus, string> = {
  acknowledged: "Принять к сведению",
  waived: "Оформить исключение",
  fixed: "Отметить исправленной",
};

// The chosen action for a single issue — reason input appears only once a steward has picked one.
type Pending = Readonly<{ issueId: string; status: ResolvableStatus }>;

function severityTone(severity: string): "ok" | "warn" | "danger" | "info" {
  switch (severity) {
    case "info":
      return "info";
    case "warning":
      return "warn";
    case "error":
    case "critical":
      return "danger";
    default:
      return "info";
  }
}

export function QualityPanel(props: QualityPanelProps) {
  const [filter, setFilter] = useState<"" | QualityIssueStatus>("");
  const [pending, setPending] = useState<Pending | undefined>(undefined);
  const [reason, setReason] = useState("");

  const query = useApiQuery(
    () =>
      invoke<QualityIssuePage>("listQualityIssues", readContext(), {
        params: { entityType: props.entityType, entityId: props.entityId },
        query: filter === "" ? {} : { status: filter },
      }),
    [props.entityType, props.entityId, filter],
  );

  const mutation = useApiMutation((issueId: string, status: ResolvableStatus) =>
    invoke<AcceptedCommand>("resolveQualityIssue", mutationContext(), {
      params: { issueId },
      body: { status, reason },
    }),
  );

  function choose(issueId: string, status: ResolvableStatus) {
    setPending({ issueId, status });
    setReason("");
  }

  function cancel() {
    setPending(undefined);
    setReason("");
  }

  async function confirm() {
    if (pending === undefined) return;
    const ok = await mutation.execute(pending.issueId, pending.status);
    if (ok) {
      setPending(undefined);
      setReason("");
      query.reload();
      props.onChanged?.();
    }
  }

  const canConfirm = reason.trim().length >= 3;

  return (
    <Panel title="Качество данных">
      <div className="dp-filters">
        <Field label="Статус">
          <select value={filter} onChange={(event) => setFilter(event.target.value as "" | QualityIssueStatus)}>
            {FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <QueryView state={query.state}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState message="Проблем качества не найдено" />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th>Атрибут</th>
                      <th>Серьёзность</th>
                      <th>Что не так</th>
                      <th>Значение</th>
                      <th>Статус</th>
                      <th>Создано</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((item) => {
                      const actionable = item.status === "open" || item.status === "acknowledged";
                      const isPending = pending?.issueId === item.issueId;
                      return (
                        <tr key={item.issueId}>
                          <td>{item.attributePath === undefined ? "—" : props.attributeLabel(item.attributePath)}</td>
                          <td>
                            <Badge tone={severityTone(item.severity)}>{label("severity", item.severity)}</Badge>
                          </td>
                          <td>{item.message}</td>
                          <td>{formatValue(item.actualValue, item.attributePath === undefined ? undefined : props.attributeType(item.attributePath))}</td>
                          <td>
                            <Badge tone={statusTone(item.status)}>{label("qualityIssueStatus", item.status)}</Badge>
                          </td>
                          <td>{formatDateTime(item.createdAt)}</td>
                          <td>
                            {!actionable ? null : isPending ? (
                              <span className="dp-field-hint">{ACTION_LABELS[pending.status]} — укажите причину ниже</span>
                            ) : (
                              <div className="dp-actions">
                                <button className="dp-button secondary" onClick={() => choose(item.issueId, "acknowledged")}>
                                  Принять
                                </button>
                                <button className="dp-button secondary" onClick={() => choose(item.issueId, "waived")}>
                                  Исключение
                                </button>
                                <button className="dp-button secondary" onClick={() => choose(item.issueId, "fixed")}>
                                  Исправлено
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {pending === undefined ? null : (
                <div className="dp-inline-reason">
                  <p className="dp-caption">
                    Действие: <b>{ACTION_LABELS[pending.status]}</b>. Укажите причину — она попадёт в историю записи.
                  </p>
                  <ReasonField value={reason} onChange={setReason} />
                  <div className="dp-actions">
                    <button className="dp-button" disabled={!canConfirm} onClick={confirm}>
                      Подтвердить
                    </button>
                    <button className="dp-button secondary" onClick={cancel}>
                      Отмена
                    </button>
                  </div>
                  <MutationStatus state={mutation.state} doneMessage="Статус обновлён" />
                </div>
              )}

              <TechnicalDetails
                title="Технические сведения (правила и ID проблем)"
                entries={page.items.map((item) => ({ label: item.ruleId, value: item.issueId }))}
              />
            </>
          )
        }
      </QueryView>
    </Panel>
  );
}
