import { operations, type OperationId } from "../generated/contracts";

export type RequestContext = Readonly<{
  accessToken: string;
  correlationId: string;
  idempotencyKey?: string;
}>;

export type PathParams = Readonly<Record<string, string>>;
export type QueryParams = Readonly<Record<string, string | number | boolean | undefined>>;

export type InvokeOptions = Readonly<{
  params?: PathParams;
  query?: QueryParams;
  body?: unknown;
}>;

export type InvokeResult<T> = Readonly<{
  status: number;
  etag?: string;
  body: T;
}>;

function resolvePath(template: string, params: PathParams): string {
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`Missing path parameter: ${name}`);
    return encodeURIComponent(value);
  });
}

function buildQuery(query: QueryParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const rendered = search.toString();
  return rendered === "" ? "" : `?${rendered}`;
}

async function request<T>(
  operationId: OperationId,
  context: RequestContext,
  options: InvokeOptions,
): Promise<InvokeResult<T>> {
  const operation = operations[operationId];
  const headers = new Headers({
    Authorization: `Bearer ${context.accessToken}`,
    "X-Correlation-Id": context.correlationId,
    "Content-Type": "application/json",
  });
  if (operation.method !== "GET") {
    if (!context.idempotencyKey) throw new Error("Mutation requires an idempotency key");
    headers.set("Idempotency-Key", context.idempotencyKey);
  }
  const path = resolvePath(operation.path, options.params ?? {});
  const query = buildQuery(options.query ?? {});
  const init: RequestInit = {
    method: operation.method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  };
  const response = await fetch(`/api/v1${path}${query}`, init);
  if (!response.ok) throw (await response.json()) as unknown;
  const etag = response.headers.get("ETag");
  return {
    status: response.status,
    ...(etag === null ? {} : { etag }),
    body: (await response.json()) as T,
  };
}

export async function invoke<T>(operationId: OperationId, context: RequestContext, options: InvokeOptions = {}): Promise<T> {
  return (await request<T>(operationId, context, options)).body;
}

export async function invokeWithMeta<T>(
  operationId: OperationId,
  context: RequestContext,
  options: InvokeOptions = {},
): Promise<InvokeResult<T>> {
  return request<T>(operationId, context, options);
}
