// R1.0/W3′ (slice 1 + backend of slice 4): Mastering Policy aggregate.
//   draft → independent publish (SoD + data_steward) → policy v1 → matching decision carries
//   policyVersion → policy v2 (threshold change) → old decisions unchanged → diff shows the
//   changed component.
//
// Run: node tools/w3-policy-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-w3";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-w3-jwks-"));
mkdirSync(jwksDir, { recursive: true });
writeFileSync(join(jwksDir, "jwks.json"), JSON.stringify({ keys: [{ ...jwk, kid: "e2e", alg: "RS256", use: "sig" }] }), "utf8");

const env = {
  ...process.env,
  POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_WORKER_DB_PASSWORD: `example_worker_${randomUUID().replaceAll("-", "")}`,
  APP_ADMIN_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  OIDC_ISSUER_URI: issuer,
  E2E_JWKS_DIR: jwksDir,
};

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[w3] ${name}: ${detail}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root, env, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: root, env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  return result.stdout.trim();
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function mintToken(subject, scopes) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "e2e" }));
  const now = Math.floor(Date.now() / 1000);
  const claims = base64url(JSON.stringify({
    iss: issuer,
    sub: subject,
    aud: "datapulse",
    exp: now + 3600,
    iat: now,
    scope: scopes,
    tenant_id: tenantId,
  }));
  const signature = Buffer.from(sign("sha256", Buffer.from(`${header}.${claims}`), privateKey)).toString("base64url");
  return `${header}.${claims}.${signature}`;
}

let webPort = "8080";

async function api(method, path, token, body, expectStatus, idempotencyKey) {
  const url = `http://127.0.0.1:${webPort}/api/v1${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey ?? randomUUID(),
      "X-Correlation-Id": randomUUID(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} expected ${expectStatus}, got ${response.status}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

async function poll(description, probe, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for ${description}`);
}

function dbQuery(sql) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "database",
    "psql", "-U", "postgres", "-d", "datapulse", "-Atc", sql,
  ]);
}

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

const supplierModel = {
  apiVersion: "datapulse.io/v1",
  domain: "procurement",
  entityType: "supplier",
  version: 1,
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal" },
    { name: "taxId", type: "string", required: true, classification: "confidential" },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
    ],
    maxClusterSize: 10,
    decision: { autoMatchAt: 150, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: {
    legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" },
    taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" },
  },
  quality: [],
  approvalPolicies: {
    supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 },
  },
  lifecycle: {
    initialState: "draft",
    states: ["draft", "published"],
    transitions: [
      { event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" },
    ],
  },
};

const componentVersions = (autoMatchAt) => ({
  model: { modelId: "supplier", version: 1 },
  thresholds: { autoMatchAt, reviewAt: 65 },
  publication: { publishedFields: ["legalName", "taxId"] },
});

const rows = [
  { externalId: "1", legalName: "ООО Альфа Трейд", taxId: "7707083893" },
  { externalId: "2", legalName: "ООО Бета Логистика", taxId: "7707083894" },
  { externalId: "3", legalName: "ООО Гамма Снаб", taxId: "7707083895" },
  { externalId: "4", legalName: "ООО Алфа Трейд", taxId: "7707083893" },
];

async function main() {
  try {
    if (process.env.CONNECTOR_ACCEPTANCE_NO_BUILD !== "1") {
      run("docker", ["compose", "-p", project, ...files, "build"]);
    }
    run("docker", ["compose", "-p", project, ...files, "up", "-d"]);
    await poll("compose health", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const services = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      return byName.get("database")?.Health === "healthy" && byName.get("application")?.Health === "healthy" ? true : null;
    });
    const psLines = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"])
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const webService = psLines.find((service) => service.Service === "web");
    webPort = String(webService?.Publishers?.find((publisher) => publisher.TargetPort === 8080)?.PublishedPort ?? "8080");

    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:model mdm:steward mdm:read mdm:change");
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "w3: supplier model" }, 202);
    step("model", "модель supplier опубликована");

    dbQuery(
      `SET datapulse.tenant_id = '${tenantId}'; SET datapulse.actor_id = 'role-provisioner'; `
      + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'steward-sergey', 'data_steward', 'w3 policy acceptance');`
    );

    const draft1 = await api("POST", "/mastering-policies", modelToken, {
      domain: "procurement",
      entityType: "supplier",
      componentVersions: componentVersions(150),
      reason: "w3: policy v1 draft",
    }, 202);
    const policyId1 = draft1.body.commandId;

    const selfPublish = await api("POST", `/mastering-policies/${policyId1}/publish`, modelToken, {
      reason: "w3: self publish must fail",
    }, 422);
    step("policy-sod", `самопубликация автора отклонена (${selfPublish.status})`);

    await api("POST", `/mastering-policies/${policyId1}/publish`, stewardToken, {
      reason: "w3: independent publish",
    }, 202);
    const list1 = await api("GET", "/mastering-policies?domain=procurement&entityType=supplier", stewardToken);
    const policy1 = list1.body.items.find((item) => item.id === policyId1);
    if (policy1.status !== "published" || policy1.version !== 1 || policy1.approvedBy !== "steward-sergey") {
      throw new Error(`policy v1 mismatch: ${JSON.stringify(policy1)}`);
    }
    step("policy-v1", "политика v1 опубликована независимым стюардом (SoD + data_steward)");

    for (const row of rows) {
      const payload = { legalName: row.legalName, taxId: row.taxId };
      await api("POST", "/source-records", ingestToken, {
        sourceSystem: "crm",
        sourceEntityType: "supplier",
        externalId: row.externalId,
        schemaVersion: 1,
        payload,
        checksum: checksumOf(payload),
      }, 202);
    }
    const matchCase = await poll("match case with policy v1", async () => {
      const list = await api("GET", "/match-cases", stewardToken);
      const mine = (list.body?.items ?? []).filter((item) => item.entityType === "supplier");
      return mine.length === 1 ? mine[0] : null;
    }, 180_000);
    const detail = await api("GET", `/match-cases/${matchCase.matchCaseId}`, stewardToken);
    const explanation = (detail.body?.explanations ?? [])[0];
    if (explanation?.policyVersion !== 1) {
      throw new Error(`match decision does not reference policy v1: ${JSON.stringify(explanation)}`);
    }
    if (explanation?.ruleVersion !== 1) {
      throw new Error(`match decision does not carry the rule version: ${JSON.stringify(explanation)}`);
    }
    step("decision-policy-v1", "matching-решение ссылается на версию политики 1 и правило v1");

    const draft2 = await api("POST", "/mastering-policies", modelToken, {
      domain: "procurement",
      entityType: "supplier",
      componentVersions: componentVersions(100),
      reason: "w3: policy v2 threshold change",
    }, 202);
    const policyId2 = draft2.body.commandId;
    await api("POST", `/mastering-policies/${policyId2}/publish`, stewardToken, {
      reason: "w3: publish v2",
    }, 202);
    const list2 = await api("GET", "/mastering-policies?domain=procurement&entityType=supplier", stewardToken);
    const policy2 = list2.body.items.find((item) => item.id === policyId2);
    if (policy2.version !== 2) throw new Error(`policy v2 missing: ${JSON.stringify(list2.body)}`);
    await sleep(3000);
    const after = await api("GET", `/match-cases/${matchCase.matchCaseId}`, stewardToken);
    if ((after.body?.explanations ?? [])[0]?.policyVersion !== 1) {
      throw new Error("policy v2 silently recalculated an old decision");
    }
    const listAfter = await api("GET", "/match-cases", stewardToken);
    if ((listAfter.body?.items ?? []).filter((item) => item.entityType === "supplier").length !== 1) {
      throw new Error("policy v2 created extra match decisions");
    }
    step("policy-v2-no-recalc", "политика v2 не пересчитала старое решение (policyVersion остался 1, кейс один)");

    const diff = await api("GET", `/mastering-policies/${policyId2}/diff?otherId=${policyId1}`, stewardToken);
    if (!(diff.body.changes ?? []).some((change) => change.includes("/thresholds/autoMatchAt"))) {
      throw new Error(`diff did not surface the threshold change: ${JSON.stringify(diff.body)}`);
    }
    step("policy-diff", `дифф политик показывает изменение компонента: ${JSON.stringify(diff.body.changes)}`);

    const reapplied = await api("POST", `/mastering-policies/${policyId2}/reapply`, modelToken, {
      reason: "w3: явный пересмотр по текущей политике",
    }, 202);
    const reapplyDraftId = reapplied.body.commandId;
    await api("POST", `/mastering-policies/${reapplyDraftId}/publish`, stewardToken, {
      reason: "w3: публикация версии после переприменения",
    }, 202);
    const list3 = await api("GET", "/mastering-policies?domain=procurement&entityType=supplier", stewardToken);
    const reapplyVersion = list3.body.items.find((item) => item.id === reapplyDraftId);
    if (reapplyVersion === undefined || reapplyVersion.status !== "published" || reapplyVersion.version !== 3) {
      throw new Error(`reapply did not create published version 3: ${JSON.stringify(reapplyVersion)}`);
    }
    const afterReapply = await api("GET", `/match-cases/${matchCase.matchCaseId}`, stewardToken);
    if ((afterReapply.body?.explanations ?? [])[0]?.policyVersion !== 1) {
      throw new Error("reapply silently changed an old decision");
    }
    const diffAfterReapply = await api("GET", `/mastering-policies/${reapplyDraftId}/diff?otherId=${policyId2}`, stewardToken);
    if ((diffAfterReapply.body.changes ?? []).length !== 0) {
      throw new Error(`reapply copy drifted from the published vector: ${JSON.stringify(diffAfterReapply.body)}`);
    }
    step("policy-reapply", "явное «переприменить» создало версию 3, старое решение не пересчитано, дифф пустой");

    process.stdout.write(`\n=== W3 POLICY ACCEPTANCE PROTOCOL ===\n${steps.map((item) => `01. ${item}`).join("\n")}\n=== W3 POLICY ACCEPTANCE PASSED ===\n`);
  } finally {
    if (process.env.CONNECTOR_ACCEPTANCE_KEEP !== "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`W3 POLICY ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
