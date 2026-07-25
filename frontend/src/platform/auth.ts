import { accessToken, clearAccessToken, clearIdToken, idToken, setAccessToken, setIdToken } from "./session";
import { exchangeAuthorizationCode } from "./http";

const CLIENT_ID = "datapulse-staging";
// P2-I5: the identity-provider URL is a DEPLOYMENT fact, not a constant. It used to be hardcoded to
// port 8081 of whatever host served the UI, so the same build served on any other port sent users
// to authenticate against whatever happened to be listening on 8081 there — the wrong identity
// provider, silently. It is now a build-time setting whose default is the historical value, so
// existing deployments are unchanged and a differently-ported one can state its own.
const CONFIGURED_REALM_URL = String(import.meta.env["VITE_OIDC_REALM_URL"] ?? "").trim();
const REALM_URL = CONFIGURED_REALM_URL !== ""
  ? CONFIGURED_REALM_URL.replace(/\/+$/u, "")
  : `${window.location.protocol}//${window.location.hostname}:8081/realms/datapulse`;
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
  const tokens = await exchangeAuthorizationCode(`${REALM_URL}/protocol/openid-connect/token`, body);
  if (!tokenIsCurrent(tokens.accessToken)) {
    throw new Error("OIDC token exchange returned no valid access token");
  }
  setAccessToken(tokens.accessToken);
  setIdToken(tokens.idToken);
  const returnTo = sessionStorage.getItem(RETURN_KEY) || "#/overview";
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  window.history.replaceState({}, "", `/${returnTo}`);
}

// Real logout: end the Keycloak SSO session via the OIDC end-session endpoint (so the next visit
// requires a fresh login), not just clear the local token. The id_token is passed as id_token_hint;
// post_logout_redirect_uri returns the browser to this app (registered on the Keycloak client).
export function logout(): void {
  const hint = idToken();
  clearAccessToken();
  clearIdToken();
  const query = new URLSearchParams({ post_logout_redirect_uri: CALLBACK_URL });
  if (hint !== "") query.set("id_token_hint", hint);
  else query.set("client_id", CLIENT_ID);
  window.location.assign(`${REALM_URL}/protocol/openid-connect/logout?${query}`);
}
