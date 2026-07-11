import type { RequestContext } from "./http";

const TOKEN_STORAGE_KEY = "datapulse.accessToken";

export function accessToken(): string {
  return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
}

export function setAccessToken(token: string): void {
  window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearAccessToken(): void {
  window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function readContext(): RequestContext {
  return {
    accessToken: accessToken(),
    correlationId: crypto.randomUUID(),
  };
}

export function mutationContext(): RequestContext {
  return {
    accessToken: accessToken(),
    correlationId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  };
}

export type SessionIdentity = Readonly<{
  subject: string;
  scopes: readonly string[];
}>;

// Non-secret identity derived from the access token for display on the Обзор screen.
// Only the subject and granted scopes are exposed — never the token itself.
export function sessionIdentity(): SessionIdentity | undefined {
  const token = accessToken();
  if (token === "") return undefined;
  const payloadPart = token.split(".")[1];
  if (payloadPart === undefined) return undefined;
  try {
    const json = atob(payloadPart.replaceAll("-", "+").replaceAll("_", "/"));
    const payload = JSON.parse(json) as { sub?: unknown; scope?: unknown };
    const subject = typeof payload.sub === "string" ? payload.sub : "—";
    const scopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter((s) => s !== "") : [];
    return { subject, scopes };
  } catch {
    return undefined;
  }
}
