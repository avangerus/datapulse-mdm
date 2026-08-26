// Delivery-admin inventory acceptance. This is a live staging probe for the additive read contract;
// it deliberately does not mutate delivery state. The frozen S1/S2/S3 suites remain the authority
// for delivery mutation/consumer semantics; this probe owns the new admin inventory route.

import { ENV_FILE, STAGING, parseEnvFile } from "./staging.mjs";

const env = parseEnvFile(ENV_FILE);
const TOKEN_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const API_URL = "http://localhost:8080/api/v1";

async function clientToken(clientId, clientSecret) {
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new Error(`client token failed: ${response.status}`);
  return (await response.json()).access_token;
}

async function passwordToken(username, password) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password, scope: "openid" }),
  });
  if (!response.ok) throw new Error(`password token failed for ${username}: ${response.status}`);
  return (await response.json()).access_token;
}

async function inventory(token) {
  const headers = token === "" ? {} : { authorization: `Bearer ${token}` };
  const response = await fetch(`${API_URL}/delivery/admin/subscriptions`, {
    headers,
  });
  const body = await response.text();
  let parsed;
  try { parsed = body === "" ? undefined : JSON.parse(body); } catch { parsed = undefined; }
  return { status: response.status, body: parsed };
}

async function getJson(token, path) {
  const response = await fetch(`${API_URL}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.text();
  let parsed;
  try { parsed = body === "" ? undefined : JSON.parse(body); } catch { parsed = undefined; }
  return { status: response.status, body: parsed };
}

const adminToken = await clientToken(STAGING.deliveryAdminClientId, env.DELIVERY_ADMIN_CLIENT_SECRET);
const humanAdminToken = await passwordToken("delivery-admin-user", env.DELIVERY_ADMIN_USER_PASSWORD);
const consumerToken = await clientToken(STAGING.consumerAClientId, env.CONSUMER_A_CLIENT_SECRET);
const tenantBoundNonAdminToken = await passwordToken("tenant2-user", env.TENANT2_USER_PASSWORD);
const admin = await inventory(adminToken);
const humanAdmin = await inventory(humanAdminToken);
const consume = await inventory(consumerToken);
const tenantBoundNonAdmin = await inventory(tenantBoundNonAdminToken);
const anonymous = await inventory("");
const models = await getJson(adminToken, "/models");
const humanModels = await getJson(humanAdminToken, "/models");

if (admin.status !== 200 || !Array.isArray(admin.body) || admin.body.length === 0) {
  throw new Error(`delivery-admin inventory expected non-empty array, got ${admin.status}`);
}
for (const row of admin.body) {
  const state = row.projectionState;
  const allowlistIsArray = Array.isArray(row.fieldAllowlist);
  const allowlistIsNull = row.fieldAllowlist === null;
  const revisionsAreIntegers = Number.isInteger(row.projectionRevision) && Number.isInteger(row.contractRevision);
  if (!["VALID", "QUARANTINED", "MISSING"].includes(state)) throw new Error(`unknown projectionState ${state}`);
  if (state === "VALID" && (!allowlistIsArray || !revisionsAreIntegers)) throw new Error("VALID projection must expose an array allowlist and real revisions");
  if (state === "QUARANTINED" && (!allowlistIsNull || !revisionsAreIntegers)) throw new Error("QUARANTINED projection must preserve null allowlist with real revisions");
  if (state === "MISSING" && (!allowlistIsNull || row.projectionRevision !== null || row.contractRevision !== null)) throw new Error("MISSING projection must expose null allowlist and null revisions");
}
if (consume.status !== 403 || tenantBoundNonAdmin.status !== 403 || anonymous.status !== 401) {
  throw new Error(`negative auth mismatch: consume=${consume.status}, tenantBoundNonAdmin=${tenantBoundNonAdmin.status}, anonymous=${anonymous.status}`);
}
if (models.status !== 200 || !models.body || !Array.isArray(models.body.items) || models.body.items.length === 0) {
  throw new Error(`delivery-admin published model catalog expected 200/non-empty page, got ${models.status}`);
}
if (humanAdmin.status !== 200 || !Array.isArray(humanAdmin.body) || humanAdmin.body.length !== admin.body.length) {
  throw new Error(`human delivery-admin inventory expected same tenant-scoped rows, got ${humanAdmin.status}`);
}
const stableRows = (rows) => JSON.stringify(rows.slice().sort((a, b) => a.subscriptionId.localeCompare(b.subscriptionId)));
if (stableRows(humanAdmin.body) !== stableRows(admin.body)) throw new Error("human and service delivery-admin inventories differ in content");
if (humanModels.status !== 200 || !humanModels.body || !Array.isArray(humanModels.body.items) || humanModels.body.items.length === 0) {
  throw new Error(`human delivery-admin model catalog expected 200/non-empty page, got ${humanModels.status}`);
}

console.log(`DELIVERY-ADMIN-INVENTORY: PASS (service-admin=200 rows=${admin.body.length}; human-admin=200 rows=${humanAdmin.body.length}; models=${humanModels.body.items.length}; consume=${consume.status}; tenant-bound non-admin=${tenantBoundNonAdmin.status}; anonymous=${anonymous.status})`);
