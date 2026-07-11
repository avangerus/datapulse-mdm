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
  statusTone,
} from "../../shared/ui/primitives";
import { formatDateTime, formatValue } from "../../shared/format";

export type QualityPanelProps = Readonly<{
  entityType: string;
  entityId: string;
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

  async function handleResolve(issueId: string, status: ResolvableStatus) {
    const ok = await mutation.execute(issueId, status);
    if (ok) {
      setReason("");
      query.reload();
      props.onChanged?.();
    }
  }

  const canAct = reason.trim().length >= 3;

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
            <table className="dp-table">
              <thead>
                <tr>
                  <th>Правило</th>
                  <th>Атрибут</th>
                  <th>Серьёзность</th>
                  <th>Сообщение</th>
                  <th>Значение</th>
                  <th>Статус</th>
                  <th>Создано</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr key={item.issueId}>
                    <td>{item.ruleId}</td>
                    <td>{item.attributePath ?? "—"}</td>
                    <td>
                      <Badge tone={severityTone(item.severity)}>{label("severity", item.severity)}</Badge>
                    </td>
                    <td>{item.message}</td>
                    <td>{formatValue(item.actualValue)}</td>
                    <td>
                      <Badge tone={statusTone(item.status)}>{label("qualityIssueStatus", item.status)}</Badge>
                    </td>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td>
                      {item.status === "open" || item.status === "acknowledged" ? (
                        <div className="dp-actions">
                          <button
                            className="dp-button secondary"
                            disabled={!canAct}
                            onClick={() => handleResolve(item.issueId, "acknowledged")}
                          >
                            Принять
                          </button>
                          <button
                            className="dp-button secondary"
                            disabled={!canAct}
                            onClick={() => handleResolve(item.issueId, "waived")}
                          >
                            Исключение
                          </button>
                          <button
                            className="dp-button secondary"
                            disabled={!canAct}
                            onClick={() => handleResolve(item.issueId, "fixed")}
                          >
                            Исправлено
                          </button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </QueryView>
      <ReasonField value={reason} onChange={setReason} />
      <MutationStatus state={mutation.state} doneMessage="Статус обновлён" />
    </Panel>
  );
}
