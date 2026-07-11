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
