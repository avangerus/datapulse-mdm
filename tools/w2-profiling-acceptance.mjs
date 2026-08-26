// R1.0/W2′ — profiling, suggestions, full-snapshot manifest, delta and drift acceptance.
//   JDBC-источник → профиль (агрегаты, без сырых значений) → повторный профиль без
//   ложного дрейфа → предложенная v2-модель → suggestMapping с объяснением от профиля →
//   прогон среза + манифест → повторный срез (перемешанный порядок) 0 новых версий →
//   изменение данных → дрейф-issue.
//
// Run: node tools/w2-profiling-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-w2";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
  "-f", join(root, "deploy", "compose.connector.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-w2-jwks-"));
mkdirSync(jwksDir, { recursive: true });
writeFileSync(join(jwksDir, "jwks.json"), JSON.stringify({ keys: [{ ...jwk, kid: "e2e", alg: "RS256", use: "sig" }] }), "utf8");

const env = {
  ...process.env,
  POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_WORKER_DB_PASSWORD: `example_worker_${randomUUID().replaceAll("-", "")}`,
  APP_ADMIN_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  SOURCE_DB_PASSWORD: "owner_pw",
  SOURCE_PG_PASSWORD: "reader_pw",
  SOURCE_SMB_PASSWORD: "reader_pw",
  S3_SECRET: `datapulse-s3-secret-${randomUUID().replaceAll("-", "")}`,
  OIDC_ISSUER_URI: issuer,
  E2E_JWKS_DIR: jwksDir,
};

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[w2] ${name}: ${detail}\n`);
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

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (keysA.length !== keysB.length) return false;
    for (let index = 0; index < keysA.length; index++) {
      if (keysA[index] !== keysB[index]) return false;
    }
    return keysA.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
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

async function api(method, path, token, body, expectStatus) {
  const url = `http://127.0.0.1:${webPort}/api/v1${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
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

function sourceDb(sql) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "source-db",
    "psql", "-U", "source_owner", "-d", "source", "-c", sql,
  ]);
}

const supplierModel = {
  apiVersion: "datapulse.io/v1",
  domain: "procurement",
  entityType: "supplier",
  version: 1,
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal" },
    { name: "taxId", type: "string", required: true, classification: "confidential" },
    { name: "registrationNumber", type: "string", required: false, classification: "confidential" },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
    ],
    maxClusterSize: 10,
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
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

async function main() {
  try {
    if (process.env.CONNECTOR_ACCEPTANCE_NO_BUILD !== "1") {
      run("docker", ["compose", "-p", project, ...files, "build"]);
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = spawnSync("docker", ["compose", "-p", project, ...files, "up", "-d"], { stdio: "inherit", cwd: root, env });
      if (result.status === 0) break;
      if (attempt === 3) throw new Error("docker compose up -d failed after 3 attempts");
      await sleep(5000);
    }
    await poll("compose health", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const services = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      return byName.get("database")?.Health === "healthy"
        && byName.get("application")?.Health === "healthy"
        && byName.get("source-db")?.Health === "healthy" ? true : null;
    });
    const psLines = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"])
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const webService = psLines.find((service) => service.Service === "web");
    webPort = String(webService?.Publishers?.find((publisher) => publisher.TargetPort === 8080)?.PublishedPort ?? "8080");

    const configureToken = mintToken("integration-specialist", "mdm:configure mdm:read");
    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:steward mdm:read mdm:change");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "w2: supplier model" }, 202);
    step("model", "модель supplier опубликована");

    const source = await api("POST", "/source-systems", configureToken, {
      name: "W2 профиль",
      description: "JDBC-источник для профилирования",
      connectionType: "jdbc-pull",
      reason: "w2: profiling acceptance",
    }, 202);
    const sourceSystemId = source.body.commandId;
    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "w2: transport passport",
    }, 202);
    const object = await api("POST", `/source-systems/${sourceSystemId}/objects`, configureToken, {
      name: "Контрагенты",
      columns: [
        { name: "id", type: "number" },
        { name: "name", type: "string" },
        { name: "inn", type: "string" },
      ],
      reason: "w2: source object",
    }, 202);
    const sourceObjectId = object.body.commandId;

    const firstProfile = await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/profile`, configureToken, {
      maxRows: 100,
      includeRawSamples: false,
      reason: "w2: первый профиль",
    }, 200);
    const columns = new Map(firstProfile.body.profile.columns.map((column) => [column.column, column]));
    if (columns.get("id").classCandidate !== "number" || columns.get("id").keyCandidate !== true) {
      throw new Error(`id should be a number key candidate: ${JSON.stringify(columns.get("id"))}`);
    }
    if (!columns.get("inn").tagCandidates.includes("inn")) {
      throw new Error(`inn should carry the inn tag: ${JSON.stringify(columns.get("inn"))}`);
    }
    if (!columns.get("name").tagCandidates.includes("legal-name")) {
      throw new Error(`name should carry the legal-name tag: ${JSON.stringify(columns.get("name"))}`);
    }
    if (firstProfile.body.drift.length !== 0) {
      throw new Error(`first profile should have no drift: ${JSON.stringify(firstProfile.body.drift)}`);
    }
    const serialized = JSON.stringify(firstProfile.body);
    if (serialized.includes("ООО Альфа Трейд") || serialized.includes("7707083893")) {
      throw new Error("raw sample values leaked without includeRawSamples");
    }
    step("profile", "профиль построен: классы/теги/ключ, без сырых значений, drift пуст");

    const fetchedProfile = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/profile`, configureToken);
    if (!deepEqual(fetchedProfile.body.profile, firstProfile.body.profile)) {
      throw new Error(`stored profile differs from created profile: ${JSON.stringify(fetchedProfile.body)}`);
    }
    step("profile-read", "профиль читается из хранилища и совпадает с созданным");

    const secondProfile = await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/profile`, configureToken, {
      maxRows: 100,
      includeRawSamples: false,
      reason: "w2: повторный профиль",
    }, 200);
    if (secondProfile.body.drift.length !== 0) {
      throw new Error(`identical profile produced false drift: ${JSON.stringify(secondProfile.body.drift)}`);
    }
    step("profile-no-false-drift", "идентичный повторный профиль не дал ложного дрейфа");

    const suggested = await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/suggest-model`, configureToken, {
      reason: "w2: предложить модель",
    }, 200);
    if (suggested.body.apiVersion !== "datapulse.io/v2" || (suggested.body.attributes ?? []).length !== 3) {
      throw new Error(`suggested model mismatch: ${JSON.stringify(suggested.body)}`);
    }
    const innAttr = (suggested.body.attributes ?? []).find((attribute) => attribute.name === "inn");
    if (!(innAttr?.semanticTags ?? []).includes("inn")) {
      throw new Error("suggested model lost the inn tag");
    }
    const validation = await api("POST", `/models/suggested/validate`, modelToken, { definition: suggested.body }, 200);
    if (validation.body.valid !== true) {
      throw new Error(`suggested model is invalid: ${JSON.stringify(validation.body)}`);
    }
    step("suggest-model", "предложенная v2-модель валидна и сохраняет теги");

    const suggestions = await api("GET", `/mappings/suggest?sourceObjectId=${sourceObjectId}&targetEntityType=supplier`, configureToken);
    const innSuggestion = (suggestions.body.items ?? []).find((item) => item.sourceColumn === "inn");
    if (innSuggestion === undefined || !(innSuggestion.reason ?? "").includes("профиль")) {
      throw new Error(`suggestMapping lost profile explanation: ${JSON.stringify(innSuggestion)}`);
    }
    step("suggest-mapping", "suggestMapping объясняет соответствие профилем (inn)");

    const suggestedMappings = (suggestions.body.items ?? [])
      .filter((item) => item.targetAttribute !== null && item.targetAttribute !== "")
      .map((item) => ({
        sourceColumn: item.sourceColumn,
        targetAttribute: item.targetAttribute,
        transform: "trim",
      }));
    const mapping = await api("POST", "/mappings", configureToken, {
      sourceObjectId,
      targetEntityType: "supplier",
      mappings: suggestedMappings,
      reason: "w2: activate suggested mapping",
    }, 202);
    await api("POST", `/mappings/versions/${mapping.body.commandId}/activate`, configureToken, {
      reason: "w2: activate mapping",
    }, 202);
    step("mapping", "маппинг из предложений сохранён и активирован");

    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "w2: первый срез",
    }, 202);
    await poll("first run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? true : null;
    }, 120_000);
    const manifests = await poll("slice manifest present", async () => {
      const list = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/manifests`, configureToken);
      return list.body?.items?.length >= 1 ? list.body.items : null;
    }, 60_000);
    const firstManifestIds = manifests[0].externalIds;
    if (!["1", "2", "3"].every((id) => firstManifestIds.includes(id))) {
      throw new Error(`manifest missing external ids: ${JSON.stringify(firstManifestIds)}`);
    }
    step("manifest", `манифест первого среза содержит ${firstManifestIds.length} внешних ID`);
    const manifestOutbox = Number(dbQuery(
      `SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${tenantId}' AND event_type='connector.slice-manifest.recorded.v1';`
    ));
    if (manifestOutbox < 1) {
      throw new Error("slice manifest outbox event missing");
    }
    step("manifest-outbox", "событие connector.slice-manifest.recorded.v1 записано в outbox");

    const systemList = await api("GET", "/source-systems", configureToken);
    const system = systemList.body.items.find((item) => item.id === sourceSystemId);
    const versionsAfterFirst = Number(dbQuery(
      `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${system.code}';`
    ));
    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id DESC",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "w2: перемешанный порядок среза",
    }, 202);
    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "w2: повторный срез (другой порядок)",
    }, 202);
    await poll("second run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      return (runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? []).length >= 2 ? true : null;
    }, 120_000);
    const versionsAfterSecond = Number(dbQuery(
      `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${system.code}';`
    ));
    if (versionsAfterSecond !== versionsAfterFirst) {
      throw new Error(`delta violated: versions ${versionsAfterFirst} -> ${versionsAfterSecond}`);
    }
    step("delta", `повторный срез в другом порядке не создал версий: ${versionsAfterFirst} -> ${versionsAfterSecond}`);

    sourceDb("UPDATE counterparties SET inn = 'abc' WHERE id IN (2, 3);");
    const drifted = await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/profile`, configureToken, {
      maxRows: 100,
      includeRawSamples: false,
      reason: "w2: профиль после изменения данных",
    }, 200);
    if (!(drifted.body.drift ?? []).some((item) => typeof item === "string" && item.includes("inn"))) {
      throw new Error(`drift not detected after data change: ${JSON.stringify(drifted.body.drift)}`);
    }
    step("drift", `дрейф обнаружен после изменения данных: ${JSON.stringify(drifted.body.drift)}`);
    const driftOutbox = Number(dbQuery(
      `SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${tenantId}' AND event_type='connector.profile.saved.v1' AND (payload->>'driftCount')::int >= 1;`
    ));
    if (driftOutbox < 1) {
      throw new Error("drift outbox event with driftCount>=1 missing");
    }
    step("drift-outbox", "событие connector.profile.saved.v1 с дрейфом записано в outbox");

    process.stdout.write(`\n=== W2 PROFILING ACCEPTANCE PROTOCOL ===\n${steps.map((item) => `01. ${item}`).join("\n")}\n=== W2 PROFILING ACCEPTANCE PASSED ===\n`);
  } finally {
    if (process.env.CONNECTOR_ACCEPTANCE_KEEP !== "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`W2 PROFILING ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
