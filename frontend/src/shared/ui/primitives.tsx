import { useState, type ReactNode } from "react";
import type { MutationState, QueryState } from "../use-api";
import { GLOSSARY } from "../i18n";

export function Panel(props: Readonly<{ title?: string; children: ReactNode }>) {
  return (
    <section className="dp-panel">
      {props.title === undefined ? null : <h2>{props.title}</h2>}
      {props.children}
    </section>
  );
}

export function ErrorBanner(props: Readonly<{ message: string }>) {
  return <div className="dp-error">{props.message}</div>;
}

export function EmptyState(
  props: Readonly<{
    message?: string;
    title?: string;
    hint?: string;
    actionHref?: string;
    actionLabel?: string;
  }>,
) {
  return (
    <div className="dp-empty">
      {props.title === undefined ? null : <div className="dp-empty-title">{props.title}</div>}
      {props.message === undefined ? null : <div>{props.message}</div>}
      {props.hint === undefined ? null : <div className="dp-empty-hint">{props.hint}</div>}
      {props.actionHref === undefined || props.actionLabel === undefined ? null : (
        <div className="dp-actions dp-empty-actions">
          <a className="dp-button" href={props.actionHref}>
            {props.actionLabel}
          </a>
        </div>
      )}
    </div>
  );
}

export function CopyButton(props: Readonly<{ value: string; label?: string }>) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }
  return (
    <button
      type="button"
      className="dp-copy"
      aria-label={props.label ?? "Скопировать значение"}
      onClick={() => void copy()}
    >
      {copied ? "Скопировано" : "Копировать"}
    </button>
  );
}

export type TechnicalEntry = Readonly<{ label: string; value: string }>;

// Collapsible block that keeps machine identifiers (UUID, correlation/idempotency keys,
// raw enum codes, rule ids) out of the primary reading flow but copyable when needed.
export function TechnicalDetails(props: Readonly<{ entries: readonly TechnicalEntry[]; title?: string }>) {
  const visible = props.entries.filter((entry) => entry.value !== "" && entry.value !== "—");
  if (visible.length === 0) return null;
  return (
    <details className="dp-tech">
      <summary>{props.title ?? "Технические сведения"}</summary>
      <dl className="dp-tech-list">
        {visible.map((entry) => (
          <div key={entry.label} className="dp-tech-row">
            <dt>{entry.label}</dt>
            <dd>
              <code>{entry.value}</code>
              <CopyButton value={entry.value} label={`Скопировать: ${entry.label}`} />
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

// Inline "?" affordance that reveals a short Russian definition of a domain term.
export function TermHint(props: Readonly<{ term: string; definition: string }>) {
  const [open, setOpen] = useState(false);
  return (
    <span className="dp-term">
      <button
        type="button"
        className="dp-term-toggle"
        aria-expanded={open}
        aria-label={`Что такое «${props.term}»`}
        onClick={() => setOpen((value) => !value)}
      >
        ?
      </button>
      {open ? (
        <span className="dp-term-tip" role="note">
          <strong>{props.term}</strong> — {props.definition}
        </span>
      ) : null}
    </span>
  );
}

export function Glossary(props: Readonly<{ title?: string }>) {
  return (
    <Panel title={props.title ?? "Что означают термины"}>
      <dl className="dp-glossary">
        {GLOSSARY.map((item) => (
          <div key={item.term} className="dp-glossary-row">
            <dt>{item.term}</dt>
            <dd>{item.definition}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

// Reason textarea with a visible helper and an inline "too short" error after blur.
export function ReasonField(
  props: Readonly<{
    value: string;
    onChange: (value: string) => void;
    label?: string;
    rows?: number;
    minLength?: number;
  }>,
) {
  const [touched, setTouched] = useState(false);
  const min = props.minLength ?? 3;
  const tooShort = props.value.trim().length < min;
  const showError = touched && tooShort;
  return (
    <label className="dp-field">
      <span>
        {props.label ?? "Причина"} <span className="dp-req" aria-hidden="true">*</span>
      </span>
      <textarea
        value={props.value}
        rows={props.rows ?? 2}
        aria-invalid={showError}
        onChange={(event) => props.onChange(event.target.value)}
        onBlur={() => setTouched(true)}
      />
      {showError ? (
        <span className="dp-field-error" role="alert">
          Укажите причину (не менее {min} символов)
        </span>
      ) : (
        <span className="dp-field-hint">Укажите причину (не менее {min} символов)</span>
      )}
    </label>
  );
}

export function Badge(props: Readonly<{ tone?: "ok" | "warn" | "danger" | "info"; children: ReactNode }>) {
  const tone = props.tone ?? "info";
  return <span className={tone === "info" ? "dp-badge" : `dp-badge ${tone}`}>{props.children}</span>;
}

export function QueryView<T>(props: Readonly<{ state: QueryState<T>; children: (data: T) => ReactNode }>) {
  switch (props.state.kind) {
    case "loading":
      return <EmptyState message="Загрузка…" />;
    case "error":
      return <ErrorBanner message={props.state.message} />;
    case "ready":
      return <>{props.children(props.state.data)}</>;
  }
}

export function MutationStatus(props: Readonly<{ state: MutationState; doneMessage?: string }>) {
  switch (props.state.kind) {
    case "idle":
      return null;
    case "busy":
      return <div className="dp-meta">Выполняется…</div>;
    case "error":
      return <ErrorBanner message={props.state.message} />;
    case "done":
      return <div className="dp-meta">{props.doneMessage ?? "Команда принята."}</div>;
  }
}

export function Field(props: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <label className="dp-field">
      <span>{props.label}</span>
      {props.children}
    </label>
  );
}

export function statusTone(status: string): "ok" | "warn" | "danger" | "info" {
  switch (status) {
    case "published":
    case "closed":
    case "merged":
    case "approved":
    case "delivered":
      return "ok";
    case "open":
    case "draft":
    case "submitted":
    case "review-required":
    case "calculated":
      return "warn";
    case "rejected":
    case "failed":
    case "conflict":
    case "cannot-link":
      return "danger";
    default:
      return "info";
  }
}
