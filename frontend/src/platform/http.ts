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

export type OidcTokens = Readonly<{ accessToken: string; idToken: string }>;

export async function exchangeAuthorizationCode(tokenUrl: string, body: URLSearchParams): Promise<OidcTokens> {
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OIDC token exchange failed (${response.status}): ${text || "empty response"}`);
  let tokens: { access_token?: string; id_token?: string };
  try {
    tokens = JSON.parse(text) as { access_token?: string; id_token?: string };
  } catch (error) {
    throw new Error("OIDC token endpoint returned malformed JSON", { cause: error });
  }
  if (tokens.access_token === undefined) throw new Error("OIDC token endpoint returned no access token");
  return { accessToken: tokens.access_token, idToken: tokens.id_token ?? "" };
}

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
  if (context.accessToken.trim() === "") throw new Error("Authentication is required");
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
  const text = await response.text();
  let decoded: unknown;
  if (text.trim() !== "") {
    const contentType = response.headers.get("Content-Type") ?? "";
    if (contentType.includes("json")) {
      try {
        decoded = JSON.parse(text) as unknown;
      } catch (error) {
        throw new Error(`HTTP ${response.status} returned malformed JSON`, { cause: error });
      }
    } else {
      decoded = text;
    }
  }
  if (!response.ok) {
    if (decoded !== undefined) throw decoded;
    throw new Error(`HTTP ${response.status} ${response.statusText || "request failed"} (empty response)`);
  }
  if (decoded === undefined && response.status !== 204) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Нет прав на это действие (HTTP ${response.status}). Войдите под учётной записью с нужной ролью.`);
    }
    throw new Error(`HTTP ${response.status} returned an empty response where JSON was expected`);
  }
  const etag = response.headers.get("ETag");
  return {
    status: response.status,
    ...(etag === null ? {} : { etag }),
    body: decoded as T,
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
