// R1.0/P1 — Counterparty package acceptance: CRM (direct ingestion) + accounting DB (JDBC
// pull) + file (SFTP/CSV) → proposed mapping → golden → steward duplicates queue →
// SoD publication → consumer snapshot with allowlist boundary. Measures the first-domain
// time budget («≤1 рабочий день, 0 строк кода»).
//
// Run: node tools/r1-counterparty-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-r1-cp";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
  "-f", join(root, "deploy", "compose.connector.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();
const CONSUMER_SUB = "counterparty-consumer-1";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-r1cp-jwks-"));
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
  process.stdout.write(`[r1-cp] ${name}: ${detail}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root, env, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: root, env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

function dbQuery(sql) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "database",
    "psql", "-U", "postgres", "-d", "datapulse", "-Atc", sql,
  ]);
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function mintToken(sub, scopes) {
  const header = { alg: "RS256", kid: "e2e", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: issuer,
    sub,
    aud: "datapulse",
    exp: now + 3600,
    iat: now,
    scope: scopes,
    tenant_id: tenantId,
  };
  const body = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
}

let webPort = "8080";

async function api(method, path, token, body, expectStatus) {
  const headers = { Authorization: `Bearer ${token}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") {
    headers["Idempotency-Key"] = randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`http://127.0.0.1:${webPort}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} expected ${expectStatus}, got ${response.status}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

async function poll(description, probe, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function ingest(token, sourceSystem, entityType, externalId, payload) {
  await api("POST", "/source-records", token, {
    sourceSystem,
    sourceEntityType: entityType,
    externalId,
    schemaVersion: 1,
    payload,
    checksum: checksumOf(payload),
  }, 202);
}

async function findGolden(token, entityType, externalId) {
  const page = await api("GET", `/entities/${entityType}?externalId=${externalId}&pageSize=100`, token);
  return (page.body?.items ?? []).length > 0 ? page.body.items[0] : null;
}

function masterOfExternal(sourceSystemCode, externalId) {
  return dbQuery(
    `SELECT m.master_entity_id FROM mdm_data.entity_membership m
       JOIN mdm_data.source_record s ON s.id = m.source_record_id AND s.tenant_id = m.tenant_id
      WHERE m.tenant_id = '${tenantId}' AND s.source_system = '${sourceSystemCode}'
        AND s.external_id = '${externalId}' AND m.removed_at IS NULL`,
  );
}

async function publishModel(token, modelId, definition) {
  await api("POST", "/models", token, { modelId, definition }, 202);
  await api("POST", `/models/${modelId}/publish`, token, { baseVersion: 1, reason: "r1: публикация модели" }, 202);
}

async function createAndPublishChange(token, stewardToken, entityId, baseVersion, changes, reason) {
  const created = await api("POST", `/entities/${entityId}/change-requests`, token, {
    baseVersion,
    changes,
    reason,
  }, 202);
  const crId = created.body.commandId;
  await api("POST", `/change-requests/${crId}/submit`, token, undefined, 202);
  await api("POST", `/change-requests/${crId}/approve`, stewardToken, { reason: `независимое подтверждение: ${reason}` }, 202);
  await api("POST", `/change-requests/${crId}/publish`, stewardToken, undefined, 202);
  return crId;
}

async function setupConnectorSource(configureToken, kind, name, transportConfig, columns, mappings, reason) {
  const created = await api("POST", "/source-systems", configureToken, {
    name,
    description: name,
    connectionType: kind,
    reason,
  }, 202);
  const sourceSystemId = created.body.commandId;
  await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
    transportConfig,
    scheduleSeconds: 3600,
    freshnessExpectedSeconds: 7200,
    reason,
  }, 202);
  const object = await api("POST", `/source-systems/${sourceSystemId}/objects`, configureToken, {
    name,
    columns,
    reason,
  }, 202);
  const sourceObjectId = object.body.commandId;
  const mapping = await api("POST", "/mappings", configureToken, {
    sourceObjectId,
    targetEntityType: "counterparty",
    mappings,
    reason,
  }, 202);
  await api("POST", `/mappings/versions/${mapping.body.commandId}/activate`, configureToken, {
    reason,
  }, 202);
  await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
    reason,
  }, 202);
  await poll(`${name} run success`, async () => {
    const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
    return runs.body?.items?.some((item) => item.eventType === "run.succeeded") ? true : null;
  }, 120_000);
  return sourceSystemId;
}

const counterpartyModel = {
  apiVersion: "datapulse.io/v2",
  domain: "counterparty",
  entityType: "counterparty",
  version: 1,
  attributes: [
    { name: "legalName", type: "text", required: true, classification: "internal", searchable: true, semanticTags: ["legal-name"] },
    { name: "taxId", type: "text", required: true, classification: "confidential", semanticTags: ["inn"] },
    { name: "registrationNumber", type: "text", required: false, classification: "internal" },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
    ],
    decision: { autoMatchAt: 150, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: {
    legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" },
    taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" },
    registrationNumber: { id: "registrationNumberRecent", version: 1, kind: "mostRecent" },
  },
  lifecycle: {
    initialState: "draft",
    states: ["draft", "active", "archived"],
    transitions: [
      { event: "activate", from: "draft", to: "active", guards: ["reasonRequired"], approvalPolicy: "review" },
      { event: "archive", from: "active", to: "archived", guards: ["reasonRequired"], approvalPolicy: "review" },
    ],
  },
  approvalPolicies: { review: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  presentation: {
    domainLabel: "Контрагенты",
    singularLabel: "Контрагент",
    pluralLabel: "Контрагенты",
    titleAttribute: "legalName",
    listAttributes: ["legalName", "taxId"],
  },
};

const columns = [
  { name: "id", type: "number" },
  { name: "name", type: "string" },
  { name: "inn", type: "string" },
];
const mappings = [
  { sourceColumn: "id", targetAttribute: "__externalId__", transform: "trim" },
  { sourceColumn: "name", targetAttribute: "legalName", transform: "trim" },
  { sourceColumn: "inn", targetAttribute: "taxId", transform: "trim" },
];

async function main() {
  try {
    if (process.env.R1_CP_NO_BUILD !== "1") {
      run("docker", ["compose", "-p", project, ...files, "build"]);
    }
    run("docker", ["compose", "-p", project, ...files, "up", "-d"]);
    await poll("compose health", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const byName = new Map(raw.split("\n").filter(Boolean).map((line) => [JSON.parse(line).Service, JSON.parse(line)]));
      return byName.get("database")?.Health === "healthy" && byName.get("application")?.Health === "healthy" ? true : null;
    });
    const psLines = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"])
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const webService = psLines.find((service) => service.Service === "web");
    webPort = String(webService?.Publishers?.find((publisher) => publisher.TargetPort === 8080)?.PublishedPort ?? "8080");

    await poll("source-db healthy", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const byName = new Map(raw.split("\n").filter(Boolean).map((line) => [JSON.parse(line).Service, JSON.parse(line)]));
      return byName.get("source-db")?.Health === "healthy" ? true : null;
    });
    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-db",
      "psql", "-U", "source_owner", "-d", "source", "-c",
      "UPDATE counterparties SET name='ООО Вектор Плюс', inn='7704012345' WHERE id=1;",
    ]);

    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:model mdm:steward mdm:read mdm:change");
    const executorToken = mintToken("executor-erik", "mdm:change mdm:read");
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");
    const configureToken = mintToken("integration-specialist", "mdm:configure mdm:read");
    const deliveryToken = mintToken("delivery-admin", "mdm:delivery-admin mdm:read");
    const consumerToken = mintToken(CONSUMER_SUB, "mdm:consume mdm:read");

    dbQuery(
      `SET datapulse.tenant_id = '${tenantId}'; SET datapulse.actor_id = 'role-provisioner'; `
      + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'steward-sergey', 'data_steward', 'r1 counterparty acceptance');`
    );

    const startedAt = Date.now();
    await publishModel(modelToken, "counterparty", counterpartyModel);
    step("model", "модель counterparty (v2, теги legal-name/inn) опубликована");

    // CRM: direct ingestion.
    await ingest(ingestToken, "crm", "counterparty", "crm-vektor", {
      legalName: "ООО Вектор", taxId: "7704012345", registrationNumber: "RG-CRM-1",
    });
    await ingest(ingestToken, "crm", "counterparty", "crm-kaskad", {
      legalName: "ООО Каскад", taxId: "7707083899", registrationNumber: "RG-CRM-2",
    });
    step("crm", "CRM-выгрузка: 2 записи через ingestion-контракт");

    // ERP: JDBC pull from source-db.
    await setupConnectorSource(
      configureToken, "jdbc-pull", "Учётная СУБД (ERP)",
      {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      columns, mappings, "r1-cp: ERP JDBC pull",
    );
    step("erp-jdbc", "ERP (JDBC pull) прошёл: source-db → маппинг → ingestion");

    // File: SFTP/CSV pull.
    await setupConnectorSource(
      configureToken, "file-sftp", "Файловая выгрузка (SFTP)",
      {
        host: "source-sftp",
        port: 22,
        username: "source",
        secretRef: "SOURCE_PG",
        remotePath: "/exports/counterparties.csv",
        format: "csv",
        delimiter: ",",
        hasHeader: true,
      },
      columns, mappings, "r1-cp: SFTP/CSV pull",
    );
    step("file-sftp", "файловая выгрузка (SFTP/CSV) прошла через тот же ingestion-контракт");

    const fileSystem = (await api("GET", "/source-systems", configureToken)).body.items
      .find((item) => item.connectionType === "file-sftp");
    const fileSystemCode = fileSystem.code;

    // Golden records appear for the unique identities.
    const vektor = await poll("golden Вектор (CRM)", () => findGolden(stewardToken, "counterparty", "crm-vektor"));
    await poll("golden Каскад (CRM)", () => findGolden(stewardToken, "counterparty", "crm-kaskad"));
    await poll("golden Альфа (файл)", () => findGolden(stewardToken, "counterparty", "1"));
    await poll("golden Бета (файл)", () => findGolden(stewardToken, "counterparty", "2"));
    step("golden", "golden-записи появились по всем источникам (CRM/ERP/файл)");

    // Steward queue: CRM Вектор ↔ ERP Вектор Плюс (same taxId) and ERP/файл Гамма pair.
    const matchCases = await poll("duplicates queue", async () => {
      const cases = await api("GET", "/match-cases?entityType=counterparty&status=open&pageSize=50", stewardToken);
      return (cases.body?.items ?? []).length >= 2 ? cases.body.items : null;
    });
    step("duplicates", `очередь стюарда: ${matchCases.length} дела о дублях (CRM↔ERP, ERP↔файл)`);

    // Merge the Вектор pair into the CRM master; reject the Гамма pair.
    let vektorCase = null;
    for (const item of matchCases) {
      const detail = await api("GET", `/match-cases/${item.matchCaseId}`, stewardToken);
      if ([detail.body.left.externalId, detail.body.right.externalId].includes("crm-vektor")) {
        vektorCase = detail.body;
        break;
      }
    }
    if (vektorCase === null) throw new Error("Вектор pair not found in duplicates queue");
    await api("POST", `/match-cases/${vektorCase.matchCaseId}/merge`, stewardToken, {
      targetEntityId: vektor.entityId,
      reason: "r1-cp: слияние контрагента Вектор",
    }, 202);
    const otherCase = matchCases.find((item) => item.matchCaseId !== vektorCase.matchCaseId);
    await api("POST", `/match-cases/${otherCase.matchCaseId}/reject`, stewardToken, {
      resolution: "cannot-link",
      reason: "r1-cp: отклонить неоднозначную пару Гамма",
    }, 202);
    step("merge-reject", "Вектор слит в один golden, пара Гамма отклонена");

    // Publish the golden records via SoD change requests (author ≠ approver/publisher).
    const merged = await poll("merged Вектор golden", async () => {
      const view = await api("GET", `/entities/counterparty/${vektor.entityId}`, stewardToken);
      return view.body.version >= 2 ? view.body : null;
    });
    await createAndPublishChange(executorToken, stewardToken, vektor.entityId, merged.version,
      [{ op: "replace", path: "/legalName", value: merged.payload.legalName }], "r1-cp: публикация Вектор");
    const expectedMergedName = merged.payload.legalName;
    for (const [externalId, masterId] of [
      ["crm-kaskad", (await findGolden(stewardToken, "counterparty", "crm-kaskad")).entityId],
      ["1", masterOfExternal(fileSystemCode, "1")],
      ["2", masterOfExternal(fileSystemCode, "2")],
    ]) {
      const view = await api("GET", `/entities/counterparty/${masterId}`, stewardToken);
      await createAndPublishChange(executorToken, stewardToken, masterId, view.body.version,
        [{ op: "replace", path: "/legalName", value: view.body.payload.legalName }], `r1-cp: публикация ${externalId}`);
    }
    step("publish-sod", "golden опубликованы через SoD change request (исполнитель ≠ согласующий)");

    // Consumer snapshot with allowlist boundary.
    const consumer = await api("POST", "/delivery/consumers", deliveryToken, {
      iss: issuer,
      sub: CONSUMER_SUB,
      displayName: "R1 Counterparty consumer",
    }, 202);
    const consumerId = consumer.body.commandId;
    const subscription = await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, deliveryToken, {
      entityType: "counterparty",
      targetFreshnessSeconds: 3600,
      fieldAllowlist: ["/legalName", "/taxId"],
    }, 202);
    const subscriptionId = subscription.body.commandId;
    const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, consumerToken, {}, 202);
    const snapshotId = build.body.commandId;
    const manifest = await poll("snapshot READY", async () => {
      const current = await api("GET", `/delivery/snapshots/${snapshotId}`, consumerToken);
      return current.body?.state === "READY" ? current.body : null;
    }, 90_000);
    const partResponse = await fetch(`http://127.0.0.1:${webPort}/api/v1/delivery/snapshots/${snapshotId}/parts/1`, {
      headers: { Authorization: `Bearer ${consumerToken}`, "X-Correlation-Id": randomUUID() },
    });
    if (partResponse.status !== 200) throw new Error(`part download failed: ${partResponse.status}`);
    const lines = (await partResponse.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    if (manifest.itemCount !== 4) throw new Error(`expected 4 published items, got ${manifest.itemCount}`);
    for (const line of lines) {
      if (Object.keys(line.data).sort().join(",") !== "legalName,taxId") {
        throw new Error(`allowlist leak: ${JSON.stringify(line.data)}`);
      }
      if (String(line.data.legalName).includes("гамма")) {
        throw new Error(`rejected/unpublished record leaked into snapshot: ${JSON.stringify(line.data)}`);
      }
    }
    const mergedItem = lines.find((line) => line.data.taxId === "7704012345");
    if (mergedItem === undefined || mergedItem.data.legalName !== expectedMergedName) {
      throw new Error(`merged counterparty missing or not canonical: ${JSON.stringify(mergedItem)}`);
    }
    if (/\b(ООО|ОАО|АО)\b/.test(mergedItem.data.legalName)) {
      throw new Error(`raw legal form leaked into golden: ${mergedItem.data.legalName}`);
    }
    const elapsedMinutes = ((Date.now() - startedAt) / 60_000).toFixed(1);
    if (Number(elapsedMinutes) > 24 * 60) throw new Error(`first-domain budget exceeded: ${elapsedMinutes} min`);
    step("delivery", `потребитель получил 4 записи; allowlist не пропустил registrationNumber; Вектор = канонический «${expectedMergedName}»`);
    step("time-budget", `первый домен (модель → снапшот): ${elapsedMinutes} минут (бюджет ≤ 1 рабочий день)`);

    process.stdout.write("\n=== R1 COUNTERPARTY ACCEPTANCE PROTOCOL ===\n");
    for (const entry of steps) process.stdout.write(`${entry}\n`);
    process.stdout.write("=== R1 COUNTERPARTY ACCEPTANCE PASSED ===\n");
  } finally {
    spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", env, cwd: root });
  }
}

main().catch((error) => {
  process.stderr.write(`R1 COUNTERPARTY ACCEPTANCE FAILED: ${error.stack ?? error}\n`);
  process.exit(1);
});
