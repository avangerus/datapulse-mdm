import type { ReactNode } from "react";
import type { MutationState, QueryState } from "../use-api";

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

export function EmptyState(props: Readonly<{ message: string }>) {
  return <div className="dp-empty">{props.message}</div>;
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
