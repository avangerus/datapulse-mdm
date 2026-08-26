import type { RequestContext } from "./http";

const TOKEN_STORAGE_KEY = "datapulse.accessToken";
const ID_TOKEN_STORAGE_KEY = "datapulse.idToken";

export function accessToken(): string {
  return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
}

export function setAccessToken(token: string): void {
  window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearAccessToken(): void {
  window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

// The OIDC id_token is kept only to be handed back to Keycloak as `id_token_hint` on end-session
// logout — never sent to the API and never displayed.
export function idToken(): string {
  return window.sessionStorage.getItem(ID_TOKEN_STORAGE_KEY) ?? "";
}

export function setIdToken(token: string): void {
  window.sessionStorage.setItem(ID_TOKEN_STORAGE_KEY, token);
}

export function clearIdToken(): void {
  window.sessionStorage.removeItem(ID_TOKEN_STORAGE_KEY);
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

// A mutation context that reuses a caller-owned idempotency key, so a user/network retry of the SAME
// logical operation carries the SAME key and the server dedupes it instead of creating a duplicate.
export function mutationContextWithKey(idempotencyKey: string): RequestContext {
  return {
    accessToken: accessToken(),
    correlationId: crypto.randomUUID(),
    idempotencyKey,
  };
}

export type SessionIdentity = Readonly<{
  displayName: string;
  username: string;
  subject: string;
  scopes: readonly string[];
  realmRoles: readonly string[];
}>;

function asString(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value : "";
}

function asStringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// Whether the current user may open the source-onboarding admin contour. This mirrors the backend's
// authoritative check (realm role mdm:configure -> SCOPE_mdm:configure) — it only decides UI visibility;
// the backend enforces the same capability independently, so hiding the nav is never the security boundary.
export function canConfigureSources(): boolean {
  return sessionIdentity()?.realmRoles.includes("mdm:configure") ?? false;
}

// Delivery UI visibility mirrors the backend scopes. Realm roles are accepted as a local
// convenience for deployments that expose product capabilities as realm roles; the API remains
// authoritative and will still return 403 when the token is not allowed to perform an operation.
export function canManageDelivery(): boolean {
  const identity = sessionIdentity();
  return identity?.scopes.includes("mdm:delivery-admin") === true || identity?.realmRoles.includes("mdm:delivery-admin") === true;
}

// Whether the current user may submit change requests (backend authority SCOPE_mdm:change).
// Visibility-only: the API remains the authoritative boundary and still returns 403 on a
// token without the capability.
export function canSubmitChanges(): boolean {
  const identity = sessionIdentity();
  return identity?.scopes.includes("mdm:change") === true || identity?.realmRoles.includes("mdm:change") === true;
}

// Approve/reject/publish authority (backend SCOPE_mdm:steward). Visibility-only.
export function canDecideChanges(): boolean {
  const identity = sessionIdentity();
  return identity?.scopes.includes("mdm:steward") === true || identity?.realmRoles.includes("mdm:steward") === true;
}

// Publishing a policy version requires the model capability AND a data steward; the API also
// enforces that the publisher differs from the draft author. Visibility-only.
export function canPublishPolicies(): boolean {
  const identity = sessionIdentity();
  const hasModel = identity?.scopes.includes("mdm:model") === true || identity?.realmRoles.includes("mdm:model") === true;
  return hasModel && canDecideChanges();
}

// The policy screen needs the model capability (create/publish drafts). Visibility-only.
export function canManagePolicies(): boolean {
  const identity = sessionIdentity();
  return identity?.scopes.includes("mdm:model") === true || identity?.realmRoles.includes("mdm:model") === true;
}


// Non-secret identity derived from the access token for display on the Обзор screen. A human-readable
// name (from preferred_username / name / given+family) is exposed for display; the subject UUID and raw
// scope codes are kept for the «Технические сведения» block. The token itself is never exposed.
export function sessionIdentity(): SessionIdentity | undefined {
  const token = accessToken();
  if (token === "") return undefined;
  const payloadPart = token.split(".")[1];
  if (payloadPart === undefined) return undefined;
  try {
    const json = atob(payloadPart.replaceAll("-", "+").replaceAll("_", "/"));
    const payload = JSON.parse(json) as Record<string, unknown>;
    const subject = asString(payload["sub"]) || "—";
    const username = asString(payload["preferred_username"]);
    const fullName = asString(payload["name"]);
    const composed = [asString(payload["given_name"]), asString(payload["family_name"])].filter((p) => p !== "").join(" ");
    const displayName = fullName || composed || username || subject;
    const scopes = asString(payload["scope"]).split(" ").filter((s) => s !== "");
    const realmRoles = asStringList(payload["realm_roles"]);
    return { displayName, username, subject, scopes, realmRoles };
  } catch {
    return undefined;
  }
}
