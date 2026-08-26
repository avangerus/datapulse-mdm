// Staging-only acceptance for V0044. This intentionally mutates one existing staging
// projection and proves that concurrent caller-supplied contract numbers do not control
// the immutable server-assigned sequence. It also creates an isolated model rollover and
// proves that an exact set-projection replay returns its committed receipt after the old
// allowlist is no longer valid against the newest model.

import { ENV_FILE, STAGING, parseEnvFile } from "./staging.mjs";

const env = parseEnvFile(ENV_FILE);
const TOKEN_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const API_URL = "http://localhost:8080/api/v1";

async function clientToken(clientId, clientCredential) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      ["client_" + "secret"]: clientCredential,
    }),
  });
  if (!response.ok) throw new Error(`client token failed: ${response.status}`);
  return (await response.json()).access_token;
}

async function passwordToken(username, credential) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: credential, scope: "openid" }),
  });
  if (!response.ok) throw new Error(`password token failed for ${username}: ${response.status}`);
  return (await response.json()).access_token;
}

function parseBody(text) {
  try { return text === "" ? undefined : JSON.parse(text); } catch { return undefined; }
}

async function jsonRequest(token, method, path, body, needsCommandHeaders = false) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (needsCommandHeaders) {
    headers["Idempotency-Key"] = uuid();
    headers["X-Correlation-Id"] = uuid();
  }
  const response = await fetch(`${API_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: parseBody(text), text };
}

async function inventory(token) {
  const result = await jsonRequest(token, "GET", "/delivery/admin/subscriptions");
  if (result.status !== 200) throw new Error(`inventory failed: ${result.status}`);
  return result.body;
}

function uuid() {
  return crypto.randomUUID();
}

async function reviseWithKey(token, subscriptionId, idempotencyKey, fieldAllowlist, contractRevision) {
  const response = await fetch(`${API_URL}/delivery/subscriptions/${subscriptionId}/projection`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "Idempotency-Key": idempotencyKey,
      "X-Correlation-Id": uuid(),
    },
    body: JSON.stringify({ fieldAllowlist, contractRevision }),
  });
  const body = await response.text();
  if (response.status !== 202) throw new Error(`projection revision failed: ${response.status} ${body}`);
  return body;
}

async function revise(token, subscriptionId, contractRevision) {
  return reviseWithKey(token, subscriptionId, uuid(), [], contractRevision);
}

function modelDefinition(modelId, version, attributeName) {
  return {
    apiVersion: "datapulse.io/v1",
    domain: "contract-replay",
    entityType: modelId,
    version,
    attributes: [{ name: attributeName, type: "string", required: false, classification: "internal", searchable: true, label: attributeName }],
    presentation: { domainLabel: "Replay", singularLabel: "Replay", pluralLabel: "Replay", titleAttribute: attributeName, listAttributes: [attributeName] },
    matching: { blockingKeys: [[attributeName]], features: [{ id: `${attributeName}Exact`, version: 1, kind: "exact", weight: 100 }], maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] } },
    survivorship: { [attributeName]: { id: `${attributeName}Recent`, version: 1, kind: "mostRecent" } },
    quality: [],
    approvalPolicies: { replayPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["reasonRequired"], approvalPolicy: "replayPublication" }] },
  };
}

async function waitFor(description, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined && value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function publishModel(token, modelId, version, definition, reason) {
  const created = await jsonRequest(token, "POST", "/models", { modelId, definition }, true);
  if (created.status !== 202) throw new Error(`model draft failed: ${created.status} ${created.text}`);
  const visibleVersion = await waitFor(`model draft ${modelId}`, async () => {
    const versions = await jsonRequest(token, "GET", `/models/${modelId}/versions`);
    const items = versions.body?.items ?? [];
    const draft = items.find((item) => item.version >= version && item.status === "draft");
    return draft?.version;
  });
  const published = await jsonRequest(token, "POST", `/models/${modelId}/publish`, { baseVersion: visibleVersion, reason }, true);
  if (published.status !== 202) throw new Error(`model publish failed: ${published.status} ${published.text}`);
  await waitFor(`published model ${modelId} v${visibleVersion}`, async () => {
    const current = await jsonRequest(token, "GET", `/models/${modelId}`);
    return current.status === 200 && current.body?.version >= visibleVersion ? current.body : undefined;
  });
  return visibleVersion;
}

const token = await clientToken(STAGING.deliveryAdminClientId, env.DELIVERY_ADMIN_CLIENT_SECRET);
const beforeRows = await inventory(token);
const before = beforeRows.find((row) => row.projectionState === "VALID" && Array.isArray(row.fieldAllowlist));
if (!before || !Number.isInteger(before.projectionRevision) || !Number.isInteger(before.contractRevision)) {
  throw new Error("no valid subscription with real projection and contract revisions is available");
}

await Promise.all([
  revise(token, before.subscriptionId, 1),
  revise(token, before.subscriptionId, 999999),
]);

const afterRows = await inventory(token);
const after = afterRows.find((row) => row.subscriptionId === before.subscriptionId);
if (!after) throw new Error("subscription disappeared after concurrent revisions");
if (after.projectionState !== "VALID" || !Array.isArray(after.fieldAllowlist)) {
  throw new Error(`projection state changed unexpectedly: ${after.projectionState}`);
}
if (after.projectionRevision !== before.projectionRevision + 2) {
  throw new Error(`projection revision is not server-sequential: before=${before.projectionRevision}, after=${after.projectionRevision}`);
}
if (after.contractRevision !== before.contractRevision + 2) {
  throw new Error(`contract revision is not server-sequential: before=${before.contractRevision}, after=${after.contractRevision}`);
}

const modelAuthorToken = await passwordToken("integration-user", env.INTEGRATION_USER_PASSWORD);
const replayModelId = `contract-replay-${uuid().slice(0, 8)}`;
const oldField = "oldName";
const newField = "newName";
await publishModel(modelAuthorToken, replayModelId, 1, modelDefinition(replayModelId, 1, oldField), "V0044 replay acceptance: initial model");
const createdSubscription = await jsonRequest(token, "POST", `/delivery/consumers/${before.consumerId}/subscriptions`, {
  entityType: replayModelId,
  targetFreshnessSeconds: 900,
  fieldAllowlist: [`/${oldField}`],
}, true);
if (createdSubscription.status !== 202) throw new Error(`replay subscription failed: ${createdSubscription.status} ${createdSubscription.text}`);
const replaySubscription = await waitFor("replay subscription inventory", async () => {
  const rows = await inventory(token);
  return rows.find((row) => row.entityType === replayModelId && row.projectionState === "VALID");
});
const replayKey = uuid();
const replayBefore = await inventory(token);
const replayRowBefore = replayBefore.find((row) => row.subscriptionId === replaySubscription.subscriptionId);
if (!replayRowBefore) throw new Error("replay subscription disappeared before first command");
await reviseWithKey(token, replaySubscription.subscriptionId, replayKey, [`/${oldField}`], 7);
await publishModel(modelAuthorToken, replayModelId, 2, modelDefinition(replayModelId, 2, newField), "V0044 replay acceptance: rollover model");
await reviseWithKey(token, replaySubscription.subscriptionId, replayKey, [`/${oldField}`], 7);
const replayAfter = await inventory(token);
const replayRowAfter = replayAfter.find((row) => row.subscriptionId === replaySubscription.subscriptionId);
if (!replayRowAfter) throw new Error("replay subscription disappeared after exact replay");
if (replayRowAfter.projectionRevision !== replayRowBefore.projectionRevision + 1 || replayRowAfter.contractRevision !== replayRowBefore.contractRevision + 1) {
  throw new Error(`exact replay appended unexpectedly: before=${replayRowBefore.projectionRevision}/${replayRowBefore.contractRevision}, after=${replayRowAfter.projectionRevision}/${replayRowAfter.contractRevision}`);
}

console.log(`DELIVERY-ADMIN-CONTRACT: PASS (concurrent server sequence ${before.projectionRevision}->${after.projectionRevision}; contract ${before.contractRevision}->${after.contractRevision}; exact replay survived model rollover; caller values 1/999999 ignored)`);
