import { useCallback, useEffect, useRef, useState } from "react";
import { navigate, type Route } from "../../platform/router";
import { invoke } from "../../platform/http";
import { mutationContextWithKey, readContext } from "../../platform/session";
import type { AcceptedCommand, PipelineQuarantineEntry, PipelineQuarantinePage } from "../../shared/api-types";
import { formatDateTime } from "../../shared/format";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import {
  Badge,
  EmptyState,
  MutationStatus,
  Panel,
  QueryView,
  ReasonField,
  TechnicalDetails,
} from "../../shared/ui/primitives";

export type PipelineQuarantineScreenProps = Readonly<{ route: Route }>;

const PAGE_SIZE = 50;
const UNAVAILABLE_REFERENCE = "Бизнес-объект недоступен. Установите его по Correlation ID согласно runbook до redrive.";
const IDENTIFIER = /^[a-z][a-z0-9-]{1,62}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const CONSUMER_LABELS: Readonly<Record<string, string>> = {
  matching: "Сопоставление",
  golden: "Golden Record",
  publication: "Публикация",
};

const EVENT_LABELS: Readonly<Record<string, string>> = {
  "source-record.received.v1": "Новая запись источника",
  "entity.membership-added.v1": "Связь записи с эталоном добавлена",
  "entity.membership-removed.v1": "Связь записи с эталоном снята",
  "manual-override.set.v1": "Ручное правило выбора установлено",
  "manual-override.released.v1": "Ручное правило выбора снято",
  "change-request.published.v1": "Изменение эталонной записи опубликовано",
  "match-case.review-required.v1": "Нужна проверка совпадения",
  "golden-record.calculated.v1": "Golden Record рассчитан",
  "golden-record.published.v1": "Golden Record опубликован",
  "source-record.rejected.v1": "Запись источника отклонена",
  "ingestion.batch-closed.v1": "Пакет загрузки закрыт",
  "model.published.v1": "Модель данных опубликована",
};

const AGGREGATE_LABELS: Readonly<Record<string, string>> = {
  "master-entity": "Эталонная запись",
  "source-record": "Запись источника",
  "source-record-version": "Версия записи источника",
  "match-case": "Дело о совпадении",
  "change-request": "Заявка на изменение",
  "ingestion-batch": "Пакет загрузки",
  "model": "Модель данных",
  "publication": "Публикация",
};

function consumerLabel(value: string): string {
  return CONSUMER_LABELS[value] ?? "Обработчик конвейера (уточнить в техсведениях)";
}

function eventLabel(value: string): string {
  return EVENT_LABELS[value] ?? "Событие конвейера (уточнить в техсведениях)";
}

function aggregateLabel(value: string): string {
  return AGGREGATE_LABELS[value] ?? "Объект конвейера (уточнить в техсведениях)";
}

function failureLabel(entry: PipelineQuarantineEntry): string {
  const code = entry.lastErrorCode ?? "";
  if (code.includes("55000")) return "Сработало правило модели";
  if (/event:(22023|22P02|22007|22001|23514)/u.test(code)) return "Данные не проходят проверку";
  if (entry.failureClass === "event") return "Ошибка данных или правила";
  if (entry.failureClass === "infrastructure") return "Инфраструктурный отказ";
  return "Причина требует проверки";
}

function failureTone(entry: PipelineQuarantineEntry): "warn" | "danger" | "info" {
  if (entry.failureClass === "event" || entry.lastErrorCode?.startsWith("event:") === true) return "danger";
  if (entry.failureClass === "infrastructure") return "warn";
  return "info";
}

function diagnosticHint(entry: PipelineQuarantineEntry): string {
  const code = entry.lastErrorCode ?? "";
  if (code.includes("55000")) return "Проверьте ограничение кластера или конфликт правила в опубликованной модели, затем повторите.";
  if (/event:(22023|22P02|22007|22001|23514)/u.test(code)) return "Проверьте входные данные и опубликованную схему, устраните конфликт, затем повторите.";
  if (code.startsWith("infrastructure:")) return "Сначала восстановите зависимость или доступ, затем повторите обработку.";
  if (code.startsWith("unclassified:")) return "Тип отказа не распознан: передайте код владельцу платформы до redrive.";
  if (code.startsWith("event:")) return "Обработчик стабильно отклонял именно это событие; проверьте правило и данные.";
  return "Проверьте технические сведения и устраните причину перед возвратом в очередь.";
}

// This route allowlist is intentionally smaller than the API's resource vocabulary. A UUID from
// an event is navigable only where the existing product has a corresponding, access-controlled
// screen; every other reference remains a readable label, never a guessed URL.
function referenceRoute(entry: PipelineQuarantineEntry): string | undefined {
  const target = entry.businessReference?.target;
  if (target === undefined || !UUID.test(target.resourceId)) return undefined;
  if (target.resourceType === "master-entity" && target.entityType !== undefined && IDENTIFIER.test(target.entityType)) {
    return `/entities/${target.entityType}/${target.resourceId}`;
  }
  if (target.resourceType === "match-case") return `/duplicates/${target.resourceId}`;
  return undefined;
}

function ObjectReference(props: Readonly<{ entry: PipelineQuarantineEntry }>) {
  const reference = props.entry.businessReference;
  const route = referenceRoute(props.entry);
  const label = reference?.label ?? UNAVAILABLE_REFERENCE;
  return (
    <div>
      {route === undefined ? <b>{label}</b> : (
        <button className="dp-button secondary" type="button" onClick={() => navigate(route)}>{label}</button>
      )}
      {reference?.context === undefined ? null : <small className="dp-caption" style={{ display: "block" }}>{reference.context}</small>}
    </div>
  );
}

type RedriveTarget = Readonly<{ eventId: string; consumer: string }>;

function targetKey(target: RedriveTarget): string {
  return `${target.eventId}:${target.consumer}`;
}

export function PipelineQuarantineScreen(_props: PipelineQuarantineScreenProps) {
  const [pageToken, setPageToken] = useState<string | undefined>(undefined);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [rows, setRows] = useState<readonly PipelineQuarantineEntry[]>([]);
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const [target, setTarget] = useState<RedriveTarget | undefined>(undefined);
  const [reason, setReason] = useState("");
  const mutationKeys = useRef(new Map<string, string>());
  const redriveHeading = useRef<HTMLHeadingElement>(null);
  const redriveTriggers = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusKey = useRef<string | undefined>(undefined);

  const query = useApiQuery(
    async () => ({
      requestedPageToken: pageToken,
      requestedGeneration: refreshGeneration,
      page: await invoke<PipelineQuarantinePage>("listPipelineQuarantine", readContext(), {
        query: { limit: PAGE_SIZE, pageToken },
      }),
    }),
    [pageToken, refreshGeneration],
  );

  useEffect(() => {
    if (query.state.kind !== "ready") return;
    // useApiQuery keeps the previous ready value for one render while a dependency change starts
    // the new request. Do not append that old page when the operator clicks «Показать ещё».
    if (query.state.data.requestedPageToken !== pageToken || query.state.data.requestedGeneration !== refreshGeneration) return;
    const loaded = query.state.data.page;
    setRows((current) => pageToken === undefined ? loaded.items : [...current, ...loaded.items]);
    setNextPageToken(loaded.nextPageToken ?? undefined);
  }, [pageToken, query.state, refreshGeneration]);

  const reloadAll = useCallback(() => {
    setRows([]);
    setNextPageToken(undefined);
    setPageToken(undefined);
    setRefreshGeneration((value) => value + 1);
  }, []);

  const redrive = useApiMutation(useCallback(async (entry: PipelineQuarantineEntry, explanation: string) => {
    // Idempotency is scoped to one quarantine generation. The same event/consumer
    // may legitimately return to quarantine after a later failed redrive.
    const key = `${entry.eventId}:${entry.consumer}:${entry.redriveCount}`;
    const idempotencyKey = mutationKeys.current.get(key) ?? crypto.randomUUID();
    mutationKeys.current.set(key, idempotencyKey);
    await invoke<AcceptedCommand>("redrivePipelineEvent", mutationContextWithKey(idempotencyKey), {
      params: { eventId: entry.eventId },
      body: { consumer: entry.consumer, reason: explanation.trim() },
    });
  }, []));

  const selected = target === undefined ? undefined : rows.find(
    (entry) => entry.eventId === target.eventId && entry.consumer === target.consumer,
  );

  useEffect(() => {
    if (selected !== undefined) {
      redriveHeading.current?.focus();
      return;
    }
    const key = returnFocusKey.current;
    returnFocusKey.current = undefined;
    const trigger = key === undefined ? undefined : redriveTriggers.current.get(key);
    if (trigger?.isConnected) trigger.focus();
  }, [selected?.eventId, selected?.consumer]);

  function selectRedrive(entry: PipelineQuarantineEntry) {
    returnFocusKey.current = undefined;
    setTarget({ eventId: entry.eventId, consumer: entry.consumer });
    setReason("");
    redrive.reset();
  }

  function cancelRedrive() {
    if (target !== undefined) returnFocusKey.current = targetKey(target);
    setTarget(undefined);
    setReason("");
  }

  async function submitRedrive() {
    if (selected === undefined || reason.trim().length < 3) return;
    const accepted = await redrive.execute(selected, reason);
    if (accepted) {
      setTarget(undefined);
      setReason("");
      reloadAll();
    }
  }

  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Операции</div>
          <h1>Карантин конвейера</h1>
          <p>
            Здесь видны события, которые один обработчик остановил после повторяющейся ошибки.
            Исправьте причину, затем верните событие в очередь ровно для этого обработчика.
          </p>
        </div>
        <button className="dp-button secondary" type="button" onClick={reloadAll} disabled={query.state.kind === "loading"}>
          Обновить
        </button>
      </div>

      <MutationStatus
        state={redrive.state}
        doneMessage="Событие возвращено в очередь. Новый статус появится после следующего тика конвейера."
      />

      {selected !== undefined ? (
        <Panel>
          <h2 ref={redriveHeading} tabIndex={-1}>Возврат: {eventLabel(selected.eventType)}</h2>
          <p className="dp-caption">
            Обработчик: <b>{consumerLabel(selected.consumer)}</b>. Возвращайте событие только после устранения причины.
          </p>
          <div className="dp-caption">
            <span>Объект: </span><ObjectReference entry={selected} />
          </div>
          <ReasonField value={reason} onChange={setReason} label="Что исправлено" rows={3} minLength={3} />
          <div className="dp-actions">
            <button className="dp-button" type="button" onClick={() => void submitRedrive()} disabled={redrive.state.kind === "busy" || reason.trim().length < 3}>
              Вернуть в очередь
            </button>
            <button className="dp-button secondary" type="button" onClick={cancelRedrive} disabled={redrive.state.kind === "busy"}>
              Отмена
            </button>
          </div>
        </Panel>
      ) : null}

      <Panel title="События, ожидающие решения">
        <QueryView state={query.state}>
          {() => rows.length === 0 ? (
            <EmptyState
              title="Карантин пуст"
              message="Все события либо обработаны, либо продолжают ожидать следующей попытки."
            />
          ) : (
            <>
              <div className="dp-table-scroll">
                <table className="dp-table">
                  <thead>
                    <tr>
                      <th scope="col">Событие</th>
                      <th scope="col">Объект</th>
                      <th scope="col">Обработчик</th>
                      <th scope="col">Причина</th>
                      <th scope="col">Попытки</th>
                      <th scope="col">Возвраты</th>
                      <th scope="col">В карантине</th>
                      <th scope="col" aria-label="Действия" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((entry) => {
                      const isSelected = target?.eventId === entry.eventId && target.consumer === entry.consumer;
                      return (
                        <tr key={`${entry.eventId}:${entry.consumer}`}>
                          <td>
                            <b>{eventLabel(entry.eventType)}</b>
                            <small className="dp-source-chip" style={{ display: "block" }}>{aggregateLabel(entry.aggregateType)}</small>
                          </td>
                          <td><ObjectReference entry={entry} /></td>
                          <td><Badge tone="info">{consumerLabel(entry.consumer)}</Badge></td>
                          <td>
                            <Badge tone={failureTone(entry)}>{failureLabel(entry)}</Badge>
                            <small className="dp-caption" style={{ display: "block", maxWidth: 300 }}>{diagnosticHint(entry)}</small>
                          </td>
                          <td>{entry.attempts}</td>
                          <td>{entry.redriveCount}</td>
                          <td>{formatDateTime(entry.quarantinedAt)}</td>
                          <td>
                            <button
                              className="dp-button"
                              type="button"
                              ref={(node) => {
                                const key = targetKey(entry);
                                if (node === null) redriveTriggers.current.delete(key);
                                else redriveTriggers.current.set(key, node);
                              }}
                              onClick={() => selectRedrive(entry)}
                              disabled={redrive.state.kind === "busy"}
                            >
                              {isSelected ? "Выбрано" : "Исправлено — вернуть"}
                            </button>
                            <TechnicalDetails entries={[
                              { label: "Event ID", value: entry.eventId },
                              { label: "Aggregate ID", value: entry.aggregateId },
                              { label: "Correlation ID", value: entry.correlationId ?? "" },
                              { label: "Тип события", value: entry.eventType },
                              { label: "Диагностический код", value: entry.lastErrorCode ?? "" },
                              { label: "Класс отказа", value: entry.failureClass ?? "" },
                            ]} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {nextPageToken === undefined ? null : (
                <div className="dp-actions">
                  <button className="dp-button secondary" type="button" onClick={() => setPageToken(nextPageToken)} disabled={query.state.kind === "loading"}>
                    Показать ещё
                  </button>
                </div>
              )}
            </>
          )}
        </QueryView>
      </Panel>
    </div>
  );
}
