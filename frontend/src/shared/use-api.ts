import { useCallback, useEffect, useRef, useState } from "react";
import type { Problem } from "./api-types";
import { translateMessage } from "./i18n";

export type QueryState<T> =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "ready"; data: T }>;

function describeError(error: unknown): string {
  if (error && typeof error === "object" && "title" in error) {
    const problem = error as Problem;
    return problem.detail === undefined ? problem.title : `${problem.title}: ${problem.detail}`;
  }
  if (error instanceof Error) {
    return translateMessage(error.message);
  }
  return "Неизвестная ошибка";
}

export function useApiQuery<T>(load: () => Promise<T>, dependencies: readonly unknown[]): {
  state: QueryState<T>;
  reload: () => void;
} {
  const [state, setState] = useState<QueryState<T>>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    loadRef
      .current()
      .then((data) => {
        if (!cancelled) setState({ kind: "ready", data });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ kind: "error", message: describeError(error) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...dependencies, generation]);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  return { state, reload };
}

export type MutationState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "busy" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "done" }>;

export function useApiMutation<A extends readonly unknown[]>(run: (...args: A) => Promise<unknown>): {
  state: MutationState;
  execute: (...args: A) => Promise<boolean>;
  reset: () => void;
} {
  const [state, setState] = useState<MutationState>({ kind: "idle" });
  const execute = useCallback(
    async (...args: A) => {
      setState({ kind: "busy" });
      try {
        await run(...args);
        setState({ kind: "done" });
        return true;
      } catch (error: unknown) {
        setState({ kind: "error", message: describeError(error) });
        return false;
      }
    },
    [run],
  );
  const reset = useCallback(() => setState({ kind: "idle" }), []);
  return { state, execute, reset };
}
