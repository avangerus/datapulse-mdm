import { accessToken, clearAccessToken, setAccessToken } from "./session";
import { exchangeAuthorizationCode } from "./http";

const CLIENT_ID = "datapulse-staging";
const REALM_URL = `${window.location.protocol}//${window.location.hostname}:8081/realms/datapulse`;
const CALLBACK_URL = `${window.location.origin}/`;
const VERIFIER_KEY = "datapulse.oidc.verifier";
const STATE_KEY = "datapulse.oidc.state";
const RETURN_KEY = "datapulse.oidc.return";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function randomValue(size: number): string {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function tokenIsCurrent(token: string): boolean {
  try {
    const payloadPart = token.split(".")[1];
    if (payloadPart === undefined) return false;
    const payload = JSON.parse(atob(payloadPart.replaceAll("-", "+").replaceAll("_", "/"))) as { exp?: number };
    return typeof payload.exp === "number" && payload.exp * 1000 > Date.now() + 15_000;
  } catch {
    return false;
  }
}

export function isAuthenticated(): boolean {
  const token = accessToken();
  if (token !== "" && tokenIsCurrent(token)) return true;
  if (token !== "") clearAccessToken();
  return false;
}

export async function beginLogin(): Promise<never> {
  const verifier = randomValue(64);
  const state = randomValue(32);
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);
  sessionStorage.setItem(RETURN_KEY, window.location.hash || "#/overview");
  const query = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: CALLBACK_URL,
    response_type: "code",
    scope: "openid",
    state,
    code_challenge: await challenge(verifier),
    code_challenge_method: "S256",
  });
  window.location.assign(`${REALM_URL}/protocol/openid-connect/auth?${query}`);
  return new Promise<never>(() => undefined);
}

export async function completeLogin(): Promise<void> {
  const query = new URLSearchParams(window.location.search);
  const code = query.get("code");
  if (code === null) return;
  const actualState = query.get("state");
  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  if (actualState === null || expectedState === null || actualState !== expectedState || verifier === null) {
    throw new Error("OIDC callback state is invalid; login was cancelled for safety");
  }
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    redirect_uri: CALLBACK_URL,
    code,
    code_verifier: verifier,
  });
  const token = await exchangeAuthorizationCode(`${REALM_URL}/protocol/openid-connect/token`, body);
  if (!tokenIsCurrent(token)) {
    throw new Error("OIDC token exchange returned no valid access token");
  }
  setAccessToken(token);
  const returnTo = sessionStorage.getItem(RETURN_KEY) || "#/overview";
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  window.history.replaceState({}, "", `/${returnTo}`);
}

export function logout(): void {
  clearAccessToken();
  window.location.assign("/");
}
