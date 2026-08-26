// W1/R1.0 — behavioral dual-read acceptance (slice 4):
//   v1 model with explicit matching/quality config vs its v2 equivalent that relies ONLY on
//   semantic tags (inn, legal-name) for the same defaults -> identical golden outcomes, identical
//   match decisions, and negative probes (unknown tag, composite in v2, canonical number,
//   idempotent replay).
//
// Run: node tools/w1-dual-read-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-w1";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-w1-jwks-"));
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
  process.stdout.write(`[w1] ${name}: ${detail}\n`);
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

const baseModel = {
  apiVersion: "datapulse.io/v1",
  domain: "procurement",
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
  quality: [
    { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Юридическое имя обязательно" },
    { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "ИНН: 10 цифр" },
  ],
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

const v1Model = { ...baseModel, entityType: "supplier" };
const v2Model = {
  apiVersion: "datapulse.io/v2",
  domain: "procurement",
  entityType: "supplier-v2",
  version: 1,
  attributes: [
    { name: "legalName", type: "text", required: true, classification: "internal", semanticTags: ["legal-name"] },
    { name: "taxId", type: "text", required: true, classification: "confidential", semanticTags: ["inn"] },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [],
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
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:steward mdm:read mdm:change");

    // Negative: unknown semantic tag and composite in a NEW v2 model are rejected.
    const unknownTag = structuredClone(v2Model);
    unknownTag.attributes[0] = { ...unknownTag.attributes[0], semanticTags: ["mystery-tag"] };
    await api("POST", "/models", modelToken, { modelId: "supplier-bad", definition: unknownTag }, 400);
    const compositeV2 = structuredClone(v2Model);
    compositeV2.attributes = [...compositeV2.attributes, { name: "legalAddress", type: "composite", required: false, classification: "internal" }];
    await api("POST", "/models", modelToken, { modelId: "supplier-bad2", definition: compositeV2 }, 400);
    step("negative-contract", "неизвестный тег и composite в новом v2 отклонены (400)");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: v1Model }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "w1 dual-read: v1" }, 202);
    await api("POST", "/models", modelToken, { modelId: "supplier-v2", definition: v2Model }, 202);
    await api("POST", "/models/supplier-v2/publish", modelToken, { baseVersion: 1, reason: "w1 dual-read: v2" }, 202);
    step("models", "v1 и v2 модели опубликованы");

    for (const entityType of ["supplier", "supplier-v2"]) {
      for (const row of rows) {
        const payload = { legalName: row.legalName, taxId: row.taxId };
        await api("POST", "/source-records", ingestToken, {
          sourceSystem: "crm",
          sourceEntityType: entityType,
          externalId: row.externalId,
          schemaVersion: 1,
          payload,
          checksum: checksumOf(payload),
        }, 202);
      }
    }
    step("ingest", "4 записи загружены в оба контура");

    const goldens = {};
    for (const entityType of ["supplier", "supplier-v2"]) {
      goldens[entityType] = await poll(`golden ${entityType}`, async () => {
        const found = [];
        for (const row of rows) {
          const list = await api("GET", `/entities/${entityType}?externalId=${row.externalId}`, stewardToken);
          if (list.body?.items?.length === 0) return null;
          const item = list.body.items[0];
          const detail = await api("GET", `/entities/${entityType}/${item.entityId}`, stewardToken);
          found.push({ entityId: item.entityId, payload: detail.body.payload, version: detail.body.version });
        }
        return found;
      }, 180_000);
    }
    for (let index = 0; index < rows.length; index++) {
      const v1Payload = goldens.supplier[index].payload;
      const v2Payload = goldens["supplier-v2"][index].payload;
      if (canonical(v1Payload) !== canonical(v2Payload)) {
        throw new Error(`golden divergence at ${rows[index].externalId}: v1=${canonical(v1Payload)} v2=${canonical(v2Payload)}`);
      }
      if (goldens.supplier[index].version !== goldens["supplier-v2"][index].version) {
        throw new Error(`golden version divergence at ${rows[index].externalId}`);
      }
    }
    step("golden", "golden payload и версии идентичны между v1 и v2 (4/4)");

    const cases = {};
    for (const entityType of ["supplier", "supplier-v2"]) {
      cases[entityType] = await poll(`match case ${entityType}`, async () => {
        const list = await api("GET", "/match-cases", stewardToken);
        const mine = (list.body?.items ?? []).filter((item) => item.entityType === entityType);
        return mine.length === 1 ? mine : null;
      }, 120_000);
    }
    if (cases.supplier.length !== 1 || cases["supplier-v2"].length !== 1) {
      throw new Error(`expected one review case per model: v1=${cases.supplier.length} v2=${cases["supplier-v2"].length}`);
    }
    step("matching", "оба контура дали ровно один review-кейс (taxIdExact 100 + similarity 25 < autoMatchAt 150)");

    // Canonical number: same value in different representations converges in golden.
    const numberModel = {
      apiVersion: "datapulse.io/v2",
      domain: "metrics",
      entityType: "metric",
      version: 1,
      attributes: [
        { name: "label", type: "text", required: true, classification: "internal" },
        { name: "headcount", type: "number", required: false, classification: "internal" },
      ],
      matching: { blockingKeys: [["label"]], features: [{ id: "labelExact", version: 1, kind: "exact", weight: 100 }], maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] } },
      survivorship: { label: { id: "labelRecent", version: 1, kind: "mostRecent" }, headcount: { id: "headcountRecent", version: 1, kind: "mostRecent" } },
      quality: [],
      approvalPolicies: { metricPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
      lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "metricPublication" }] },
    };
    await api("POST", "/models", modelToken, { modelId: "metric", definition: numberModel }, 202);
    await api("POST", "/models/metric/publish", modelToken, { baseVersion: 1, reason: "w1 dual-read: canonical number" }, 202);
    const m1 = { label: "office", headcount: 1.10 };
    const m2 = { label: "office", headcount: "1.1" };
    await api("POST", "/source-records", ingestToken, { sourceSystem: "crm", sourceEntityType: "metric", externalId: "m1", schemaVersion: 1, payload: m1, checksum: checksumOf(m1) }, 202);
    await api("POST", "/source-records", ingestToken, { sourceSystem: "crm", sourceEntityType: "metric", externalId: "m2", schemaVersion: 1, payload: m2, checksum: checksumOf(m2) }, 202);
    const metricGolden = await poll("metric golden", async () => {
      const list = await api("GET", "/entities/metric?externalId=m1", stewardToken);
      return list.body?.items?.length > 0 ? list.body.items[0] : null;
    }, 120_000);
    const metricDetail = await api("GET", `/entities/metric/${metricGolden.entityId}`, stewardToken);
    if (metricDetail.body.payload?.headcount !== "1.1") {
      throw new Error(`canonical number failed: ${JSON.stringify(metricDetail.body.payload)}`);
    }
    step("number", `1.10 и "1.1" сошлись в каноничную форму "1.1" в golden`);

    // Idempotent replay: same key + same body -> same command id, no new source version.
    const replayKey = randomUUID();
    const idemPayload = { legalName: "ООО Идемпотентность", taxId: "7707083897" };
    const first = await api("POST", "/source-records", ingestToken, {
      sourceSystem: "crm",
      sourceEntityType: "supplier-v2",
      externalId: "idem-1",
      schemaVersion: 1,
      payload: idemPayload,
      checksum: checksumOf(idemPayload),
    }, 202, replayKey);
    const replay = await api("POST", "/source-records", ingestToken, {
      sourceSystem: "crm",
      sourceEntityType: "supplier-v2",
      externalId: "idem-1",
      schemaVersion: 1,
      payload: idemPayload,
      checksum: checksumOf(idemPayload),
    }, 202, replayKey);
    if (first.body.commandId !== replay.body.commandId) {
      throw new Error(`idempotent replay returned different command ids: ${first.body.commandId} != ${replay.body.commandId}`);
    }
    step("idempotency", "повторная отправка с тем же ключом вернула ту же команду");

    process.stdout.write(`\n=== W1 DUAL-READ ACCEPTANCE PROTOCOL ===\n${steps.map((item) => `01. ${item}`).join("\n")}\n=== W1 DUAL-READ ACCEPTANCE PASSED ===\n`);
  } finally {
    if (process.env.CONNECTOR_ACCEPTANCE_KEEP !== "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`W1 DUAL-READ ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
