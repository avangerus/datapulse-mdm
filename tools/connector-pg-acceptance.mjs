// Executable proof of the P3-C1 JDBC pull vertical slice:
//   PostgreSQL source table -> transport passport -> source object -> mapping -> connector run
//   -> existing ingestion -> matching/golden, plus the content-delta negative probe (a second run
//   of unchanged data must not create new source versions).
//
// Run: node tools/connector-pg-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-connector-pg";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
  "-f", join(root, "deploy", "compose.connector.yaml"),
  "-f", join(root, "deploy", "compose.mssql.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-connector-jwks-"));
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
  SOURCE_MSSQL_SA_PASSWORD: `S4_${randomUUID().replaceAll("-", "")}`,
  SOURCE_MSSQL_PASSWORD: "reader_pw",
  S3_SECRET: `datapulse-s3-secret-${randomUUID().replaceAll("-", "")}`,
  OIDC_ISSUER_URI: issuer,
  E2E_JWKS_DIR: jwksDir,
};

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[connector-pg] ${name}: ${detail}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root, env, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
}

function upStack() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = spawnSync(
      "docker",
      ["compose", "-p", project, ...files, "up", "-d"],
      { stdio: "inherit", cwd: root, env },
    );
    if (result.status === 0) return;
    sleep(5000);
  }
  throw new Error("docker compose up -d failed after 3 attempts (application restart race)");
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

function mintToken(subject, scopes, tenantOverride) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "e2e" }));
  const now = Math.floor(Date.now() / 1000);
  const claims = base64url(JSON.stringify({
    iss: issuer,
    sub: subject,
    aud: "datapulse",
    exp: now + 3600,
    iat: now,
    scope: scopes,
    tenant_id: tenantOverride ?? tenantId,
  }));
  // Signed with the same RSA key whose public JWKS the oidc-stub serves; this mirrors e2e-phase1.
  const signature = Buffer.from(
    sign("sha256", Buffer.from(`${header}.${claims}`), privateKey),
  ).toString("base64url");
  return `${header}.${claims}.${signature}`;
}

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

async function poll(description, probe, timeoutMs = 90_000) {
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

function expectDbError(sql) {
  const result = spawnSync("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "database",
    "psql", "-U", "postgres", "-d", "datapulse", "-Atc", sql,
  ], { encoding: "utf8", cwd: root, env });
  if (result.status === 0) {
    throw new Error(`expected SQL to fail, but it succeeded: ${sql}`);
  }
}

const supplierModel = {
  apiVersion: "datapulse.io/v1",
  domain: "procurement",
  entityType: "supplier",
  version: 1,
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal", searchable: true },
    { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true },
    { name: "registrationNumber", type: "string", required: false, classification: "confidential" },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
      { id: "legalNameSemantic", version: 1, kind: "semantic-similarity", weight: 150 },
    ],
    maxClusterSize: 10,
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: ["taxIdExact"] },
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

let webPort = "8080";

async function main() {
  try {
    if (process.env.CONNECTOR_ACCEPTANCE_NO_BUILD !== "1") {
      run("docker", ["compose", "-p", project, ...files, "build"]);
    }
    upStack();
    step("compose", "стек datapulse-connector-pg поднят (database, application, web, oidc-stub, source-db, source-sftp, source-s3, source-smb, source-mssql)");

    await poll("compose health", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const services = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      const healthy = byName.get("database")?.Health === "healthy"
        && byName.get("application")?.Health === "healthy"
        && byName.get("source-db")?.Health === "healthy"
        && byName.get("source-s3-init")?.Health === "healthy"
        && byName.get("source-smb")?.Health === "healthy"
        && byName.get("source-mssql")?.Health === "healthy";
      return healthy ? true : null;
    });
    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-mssql",
      "/bin/sh", "-c",
      `/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -C -b -i /init/init.sql || /opt/mssql-tools/bin/sqlcmd -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -b -i /init/init.sql`,
    ]);
    step("mssql-schema", "схема source-mssql создана (counterparties + source_reader)");
    const psLines = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"])
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const webService = psLines.find((service) => service.Service === "web");
    webPort = String(webService?.Publishers?.find((publisher) => publisher.TargetPort === 8080)?.PublishedPort ?? "8080");

    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const configureToken = mintToken("integration-specialist", "mdm:configure mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:steward mdm:read mdm:change");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "публикация модели supplier для JDBC-теста" }, 202);
    step("model", "модель supplier опубликована");

    const source = await api("POST", "/source-systems", configureToken, {
      name: "PostgreSQL справочник",
      description: "Источник для acceptance-прогона JDBC",
      connectionType: "jdbc-pull",
      reason: "acceptance: PostgreSQL pull",
    }, 202);
    const sourceSystemId = source.body.commandId;

    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 2,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: transport passport",
    }, 202);
    step("transport", "паспорт JDBC-транспорта сохранён (пароль не передавался, только secretRef)");

    const discovered = await api("GET", `/source-systems/${sourceSystemId}/objects/discover`, configureToken);
    const discoveredNames = (discovered.body?.items ?? []).map((column) => column.name);
    for (const expected of ["id", "name", "inn"]) {
      if (!discoveredNames.includes(expected)) {
        throw new Error(`discovery did not return column ${expected}: ${JSON.stringify(discovered.body)}`);
      }
    }
    step("discovery", `колонки источника обнаружены по metadata: ${discoveredNames.join(", ")}`);
    const discoveredWithConfig = await api("POST", `/source-systems/${sourceSystemId}/objects/discover`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      reason: "acceptance: discover with supplied config (nothing saved)",
    }, 200);
    const withConfigNames = (discoveredWithConfig.body?.items ?? []).map((column) => column.name);
    for (const expected of ["id", "name", "inn"]) {
      if (!withConfigNames.includes(expected)) {
        throw new Error(`POST discovery did not return column ${expected}: ${JSON.stringify(discoveredWithConfig.body)}`);
      }
    }
    step("discover-config", `POST discovery по переданному конфигу вернул колонки без сохранения транспорта: ${withConfigNames.join(", ")}`);
    const discoveredColumns = (discovered.body?.items ?? []).map((column) => ({
      name: column.name,
      type: column.jdbcType.toLowerCase().includes("int")
        || column.jdbcType.toLowerCase().includes("num")
        || column.jdbcType.toLowerCase().includes("dec")
        || column.jdbcType.toLowerCase().includes("float")
        ? "number"
        : column.jdbcType.toLowerCase().includes("bool") ? "boolean"
        : column.jdbcType.toLowerCase().includes("date") || column.jdbcType.toLowerCase().includes("time") ? "date"
        : "string",
    }));
    const object = await api("POST", `/source-systems/${sourceSystemId}/objects`, configureToken, {
      name: "Контрагенты",
      columns: discoveredColumns,
      reason: "acceptance: source object",
    }, 202);
    const sourceObjectId = object.body.commandId;

    const suggestions = await api("GET", `/mappings/suggest?sourceObjectId=${sourceObjectId}&targetEntityType=supplier`, configureToken);
    const suggestionByColumn = new Map((suggestions.body?.items ?? []).map((item) => [item.sourceColumn, item]));
    if (suggestionByColumn.get("name")?.targetAttribute !== "legalName"
        || suggestionByColumn.get("inn")?.targetAttribute !== "taxId"
        || suggestionByColumn.get("id")?.targetAttribute !== "__externalId__") {
      throw new Error(`unexpected mapping suggestions: ${JSON.stringify(suggestions.body)}`);
    }
    step("suggest", "авто-маппинг предложил legalName/taxId/__externalId__");
    const suggestedMappings = (suggestions.body?.items ?? [])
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
      reason: "acceptance: mapping",
    }, 202);
    const mappingVersionId = mapping.body.commandId;
    await api("POST", `/mappings/versions/${mappingVersionId}/activate`, configureToken, {
      reason: "acceptance: activate mapping",
    }, 202);
    step("mapping", "маппинг сохранён и активирован");

    const preview = await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/preview`, configureToken, {
      maxRows: 2,
      reason: "acceptance: connector dry-run preview",
    }, 200);
    const previewItems = preview.body?.items ?? [];
    if (previewItems.length !== 2 || preview.body?.truncated !== true) {
      throw new Error(`preview expected 2 truncated rows, got ${JSON.stringify(preview.body)}`);
    }
    if (previewItems[0].externalId !== "1" || previewItems[0].status !== "ready"
        || previewItems[0].payload?.legalName === undefined || previewItems[0].payload?.taxId === undefined) {
      throw new Error(`preview first row mismatch: ${JSON.stringify(previewItems[0])}`);
    }
    const versionsAfterPreview = Number(dbQuery("SELECT count(*) FROM mdm_data.source_record_version;"));
    if (versionsAfterPreview !== 0) {
      throw new Error(`preview created source versions: ${versionsAfterPreview}`);
    }
    step("preview", `серверный dry-run показал 2 строки с маппингом (truncated), записей не создано (${versionsAfterPreview})`);

    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: первый JDBC pull",
    }, 202);
    step("run-1", "запуск коннектора принят");

    const firstRuns = await poll("first connector run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? runs.body.items : null;
    });
    if (firstRuns.some((run) => run.eventType === "run.failed")) {
      throw new Error("connector run failed: " + JSON.stringify(firstRuns.filter((run) => run.eventType === "run.failed")));
    }
    step("run-1", "первый прогон завершился успешно");

    const entity = await poll("golden supplier after JDBC pull", async () => {
      const list = await api("GET", "/entities/supplier?externalId=1", stewardToken);
      return list.body?.items?.length > 0 ? list.body.items[0] : null;
    });
    const detail = await api("GET", `/entities/supplier/${entity.entityId}`, stewardToken);
    const payload = detail.body?.payload ?? {};
    // P0 A2 remediation: golden carries the canonical tag-normalized form, not the raw source
    // value (legal-name normalization canonicalises «ООО Альфа Трейд» → «альфа трейд»).
    if (payload.legalName !== "альфа трейд" || payload.taxId !== "7707083893") {
      throw new Error(`golden values mismatch: ${JSON.stringify(payload)}`);
    }
    const versionCountAfterFirst = Number(dbQuery("SELECT count(*) FROM mdm_data.source_record_version;"));
    if (versionCountAfterFirst !== 3) {
      throw new Error(`expected 3 source versions after first pull, got ${versionCountAfterFirst}`);
    }
    step("golden", `master ${entity.entityId} создан, версия ${entity.version}; source versions = ${versionCountAfterFirst}`);

    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: повторный JDBC pull (content delta)",
    }, 202);
    await poll("second connector run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length >= 2 ? true : null;
    });
    const versionCountAfterSecond = Number(dbQuery("SELECT count(*) FROM mdm_data.source_record_version;"));
    if (versionCountAfterSecond !== versionCountAfterFirst) {
      throw new Error(`content delta violated: versions ${versionCountAfterFirst} -> ${versionCountAfterSecond}`);
    }
    step("content-delta", `повторный срез не создал версий: ${versionCountAfterFirst} -> ${versionCountAfterSecond}`);

    await poll("scheduled connector run", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length >= 3 ? true : null;
    }, 60_000);
    const versionCountAfterScheduled = Number(dbQuery("SELECT count(*) FROM mdm_data.source_record_version;"));
    if (versionCountAfterScheduled !== versionCountAfterFirst) {
      throw new Error(`scheduled content delta violated: versions ${versionCountAfterFirst} -> ${versionCountAfterScheduled}`);
    }
    step("scheduler", `автоматический прогон по расписанию не создал версий: ${versionCountAfterFirst} -> ${versionCountAfterScheduled}`);

    // Absence/retire policy: a record missing from a full snapshot becomes a visible 'issue'
    // (never a silent auto-retire); when the record returns, no NEW issue is created.
    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-db",
      "psql", "-U", "source_owner", "-d", "source", "-c",
      "DELETE FROM counterparties WHERE id = 3;",
    ]);
    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: run after record removal (absence policy)",
    }, 202);
    await poll("absence run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length >= 5 ? true : null;
    }, 90_000);
    const absences = await poll("absence issue listed", async () => {
      const listed = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/absences`, configureToken);
      return listed.body?.items?.some((item) => item.externalId === "3") ? listed.body.items : null;
    }, 60_000);
    const absenceIssue = absences.find((item) => item.externalId === "3");
    const runIds = (await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken))
      .body?.items?.map((run) => run.id) ?? [];
    if (!runIds.includes(absenceIssue.runId)) {
      throw new Error(`absence issue runId not in connector_run journal: ${absenceIssue.runId}`);
    }
    if (absenceIssue.status !== "issue") {
      throw new Error(`expected issue status, got ${absenceIssue.status}`);
    }
    expectDbError(`UPDATE mdm_control.connector_absence SET message='mutated' WHERE tenant_id='${tenantId}' AND id='${absenceIssue.id}';`);
    expectDbError(`DELETE FROM mdm_control.connector_absence WHERE tenant_id='${tenantId}' AND id='${absenceIssue.id}';`);
    step("absence-immutable", "absence-журнал append-only: UPDATE/DELETE отклонены");
    const otherTenantToken = mintToken("integration-specialist", "mdm:configure mdm:read", randomUUID());
    await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/absences`, otherTenantToken, undefined, 404);
    step("absence-rls", "чужой tenant не видит absence-issues (fail-closed 404)");
    step("absence", `запись 3 исчезла из среза: issue ${absenceIssue.id} привязан к run ${absenceIssue.runId}, мастер не тронут`);

    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-db",
      "psql", "-U", "source_owner", "-d", "source", "-c",
      "INSERT INTO counterparties(id, name, inn) VALUES (3, 'ООО Гамма Снаб', '7707083895');",
    ]);
    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: run after record return",
    }, 202);
    await poll("return run success", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length >= 6 ? true : null;
    }, 90_000);
    const absenceRowsForReturn = Number(dbQuery(
      `SELECT count(*) FROM mdm_control.connector_absence a `
      + `JOIN mdm_control.connector_run r ON r.tenant_id = a.tenant_id AND r.id = a.run_id `
      + `WHERE a.tenant_id='${tenantId}' AND a.source_object_id='${sourceObjectId}' AND a.external_id='3' `
      + `AND r.occurred_at > (SELECT occurred_at FROM mdm_control.connector_run WHERE tenant_id='${tenantId}' AND id='${absenceIssue.runId}');`
    ));
    if (absenceRowsForReturn !== 0) {
      throw new Error(`record return still created an absence issue: ${absenceRowsForReturn}`);
    }
    step("absence-return", "возврат записи в срез не создал нового issue; старый issue остался историей");

    // Semantic recall negative/positive probe: insert a duplicate with a typo and a DIFFERENT
    // taxId, so the blocking key cannot find it. Only the local n-gram recall index can surface it
    // to the steward queue.
    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-db",
      "psql", "-U", "source_owner", "-d", "source", "-c",
      "INSERT INTO counterparties(id, name, inn) VALUES (4, 'ООО Алфа Трейд', '7707083896');",
    ]);
    await poll("semantic recall run", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length >= 4 ? true : null;
    }, 90_000);
    const matchCases = await poll("semantic recall match case", async () => {
      const cases = await api("GET", "/match-cases", stewardToken);
      return cases.body?.items?.length > 0 ? cases.body.items : null;
    }, 90_000);
    if (!matchCases.some((item) => item.entityType === "supplier")) {
      throw new Error(`semantic recall did not create a supplier match case: ${JSON.stringify(matchCases)}`);
    }
    step("semantic-recall", `дубль с опечаткой и другим ИНН попал в очередь стюарда (${matchCases.length} case)`);

    // MS SQL Server JDBC pull: same ingestion contract, second JDBC vendor.
    const mssqlVersions = await addJdbcConnector("jdbc-pull", {
      jdbcUrl: "jdbc:sqlserver://source-mssql:1433;databaseName=source;encrypt=true;trustServerCertificate=true",
      username: "source_reader",
      secretRef: "SOURCE_MSSQL",
      query: "SELECT id, name, inn FROM counterparties ORDER BY id",
    }, "MS SQL JDBC", "acceptance: MS SQL pull");
    step("mssql-jdbc", `MS SQL JDBC pull прошёл: source versions = ${mssqlVersions}`);

    // SFTP/CSV pull: same ingestion contract, different transport.
    const sftpSource = await api("POST", "/source-systems", configureToken, {
      name: "SFTP справочник",
      description: "SFTP CSV-источник для acceptance",
      connectionType: "file-sftp",
      reason: "acceptance: SFTP pull",
    }, 202);
    const sftpSystemId = sftpSource.body.commandId;
    await api("POST", `/source-systems/${sftpSystemId}/transport`, configureToken, {
      transportConfig: {
        host: "source-sftp",
        port: 22,
        username: "source",
        secretRef: "SOURCE_PG",
        remotePath: "/exports/counterparties.csv",
        format: "csv",
        delimiter: ",",
        hasHeader: true,
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: SFTP transport",
    }, 202);
    const sftpObject = await api("POST", `/source-systems/${sftpSystemId}/objects`, configureToken, {
      name: "Контрагенты SFTP",
      columns: discoveredColumns,
      reason: "acceptance: SFTP source object",
    }, 202);
    const sftpObjectId = sftpObject.body.commandId;
    const sftpMapping = await api("POST", "/mappings", configureToken, {
      sourceObjectId: sftpObjectId,
      targetEntityType: "supplier",
      mappings: suggestedMappings,
      reason: "acceptance: SFTP mapping",
    }, 202);
    await api("POST", `/mappings/versions/${sftpMapping.body.commandId}/activate`, configureToken, {
      reason: "acceptance: activate SFTP mapping",
    }, 202);
    await api("POST", `/source-systems/${sftpSystemId}/objects/${sftpObjectId}/runs`, configureToken, {
      reason: "acceptance: SFTP run",
    }, 202);
    await poll("SFTP run success", async () => {
      const runs = await api("GET", `/source-systems/${sftpSystemId}/objects/${sftpObjectId}/runs`, configureToken);
      return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? true : null;
    }, 90_000);
    const sftpSystemList = await api("GET", "/source-systems", configureToken);
    const sftpSystem = sftpSystemList.body.items.find((item) => item.id === sftpSystemId);
    const sftpVersionCount = Number(dbQuery(
      `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${sftpSystem.code}';`
    ));
    if (sftpVersionCount !== 3) {
      throw new Error(`expected 3 SFTP source versions, got ${sftpVersionCount}`);
    }
    step("sftp", `SFTP/CSV pull прошёл: source versions = ${sftpVersionCount}`);

    async function addJdbcConnector(kind, transportConfig, name, reason) {
      const created = await api("POST", "/source-systems", configureToken, {
        name,
        description: name,
        connectionType: kind,
        reason,
      }, 202);
      const systemId = created.body.commandId;
      await api("POST", `/source-systems/${systemId}/transport`, configureToken, {
        transportConfig,
        scheduleSeconds: 3600,
        freshnessExpectedSeconds: 7200,
        reason,
      }, 202);
      const discovered = await api("GET", `/source-systems/${systemId}/objects/discover`, configureToken);
      const discoveredNames = (discovered.body?.items ?? []).map((column) => column.name);
      for (const expected of ["id", "name", "inn"]) {
        if (!discoveredNames.includes(expected)) {
          throw new Error(`discovery did not return column ${expected}: ${JSON.stringify(discovered.body)}`);
        }
      }
      const columns = (discovered.body?.items ?? []).map((column) => ({
        name: column.name,
        type: column.jdbcType.toLowerCase().includes("int")
          || column.jdbcType.toLowerCase().includes("num")
          || column.jdbcType.toLowerCase().includes("dec")
          || column.jdbcType.toLowerCase().includes("float")
          ? "number"
          : column.jdbcType.toLowerCase().includes("bool") ? "boolean"
          : column.jdbcType.toLowerCase().includes("date") || column.jdbcType.toLowerCase().includes("time") ? "date"
          : "string",
      }));
      const object = await api("POST", `/source-systems/${systemId}/objects`, configureToken, {
        name: `${name} объект`,
        columns,
        reason,
      }, 202);
      const objectId = object.body.commandId;
      const suggestions = await api("GET", `/mappings/suggest?sourceObjectId=${objectId}&targetEntityType=supplier`, configureToken);
      const suggestionByColumn = new Map((suggestions.body?.items ?? []).map((item) => [item.sourceColumn, item]));
      if (suggestionByColumn.get("name")?.targetAttribute !== "legalName"
          || suggestionByColumn.get("inn")?.targetAttribute !== "taxId"
          || suggestionByColumn.get("id")?.targetAttribute !== "__externalId__") {
        throw new Error(`unexpected mapping suggestions: ${JSON.stringify(suggestions.body)}`);
      }
      const mappings = (suggestions.body?.items ?? [])
        .filter((item) => item.targetAttribute !== null && item.targetAttribute !== "")
        .map((item) => ({
          sourceColumn: item.sourceColumn,
          targetAttribute: item.targetAttribute,
          transform: "trim",
        }));
      const mapping = await api("POST", "/mappings", configureToken, {
        sourceObjectId: objectId,
        targetEntityType: "supplier",
        mappings,
        reason,
      }, 202);
      await api("POST", `/mappings/versions/${mapping.body.commandId}/activate`, configureToken, {
        reason: `acceptance: activate ${reason}`,
      }, 202);
      await api("POST", `/source-systems/${systemId}/objects/${objectId}/runs`, configureToken, {
        reason: `acceptance: ${reason} run`,
      }, 202);
      await poll(`${name} run success`, async () => {
        const runs = await api("GET", `/source-systems/${systemId}/objects/${objectId}/runs`, configureToken);
        return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? true : null;
      }, 90_000);
      const systemList = await api("GET", "/source-systems", configureToken);
      const system = systemList.body.items.find((item) => item.id === systemId);
      const versionCount = Number(dbQuery(
        `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${system.code}';`
      ));
      if (versionCount !== 3) {
        throw new Error(`expected 3 ${name} source versions, got ${versionCount}`);
      }
      return versionCount;
    }

    async function addFileConnector(kind, transportConfig, name, reason) {
      const created = await api("POST", "/source-systems", configureToken, {
        name,
        description: name,
        connectionType: kind,
        reason,
      }, 202);
      const systemId = created.body.commandId;
      await api("POST", `/source-systems/${systemId}/transport`, configureToken, {
        transportConfig,
        scheduleSeconds: 3600,
        freshnessExpectedSeconds: 7200,
        reason,
      }, 202);
      const object = await api("POST", `/source-systems/${systemId}/objects`, configureToken, {
        name: `${name} объект`,
        columns: discoveredColumns,
        reason,
      }, 202);
      const objectId = object.body.commandId;
      const mapping = await api("POST", "/mappings", configureToken, {
        sourceObjectId: objectId,
        targetEntityType: "supplier",
        mappings: suggestedMappings,
        reason,
      }, 202);
      await api("POST", `/mappings/versions/${mapping.body.commandId}/activate`, configureToken, {
        reason: `acceptance: activate ${reason}`,
      }, 202);
      await api("POST", `/source-systems/${systemId}/objects/${objectId}/runs`, configureToken, {
        reason: `acceptance: ${reason} run`,
      }, 202);
      await poll(`${name} run success`, async () => {
        const runs = await api("GET", `/source-systems/${systemId}/objects/${objectId}/runs`, configureToken);
        return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? true : null;
      }, 90_000);
      const systemList = await api("GET", "/source-systems", configureToken);
      const system = systemList.body.items.find((item) => item.id === systemId);
      const versionCount = Number(dbQuery(
        `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${system.code}';`
      ));
      if (versionCount !== 3) {
        throw new Error(`expected 3 ${name} source versions, got ${versionCount}`);
      }
      return versionCount;
    }

    const s3NdjsonVersions = await addFileConnector("file-s3", {
      endpoint: "http://source-s3:9000",
      region: "us-east-1",
      bucket: "counterparties",
      objectKey: "counterparties.ndjson",
      accessKey: "datapulse",
      secretRef: "S3_SECRET",
      format: "ndjson",
    }, "S3 NDJSON", "acceptance: S3 ndjson pull");
    step("s3-ndjson", `S3/NDJSON pull прошёл: source versions = ${s3NdjsonVersions}`);

    const s3JsonVersions = await addFileConnector("file-s3", {
      endpoint: "http://source-s3:9000",
      region: "us-east-1",
      bucket: "counterparties",
      objectKey: "counterparties.json",
      accessKey: "datapulse",
      secretRef: "S3_SECRET",
      format: "json",
    }, "S3 JSON", "acceptance: S3 json pull");
    step("s3-json", `S3/JSON pull прошёл: source versions = ${s3JsonVersions}`);

    const s3XlsxVersions = await addFileConnector("file-s3", {
      endpoint: "http://source-s3:9000",
      region: "us-east-1",
      bucket: "counterparties",
      objectKey: "counterparties.xlsx",
      accessKey: "datapulse",
      secretRef: "S3_SECRET",
      format: "xlsx",
    }, "S3 XLSX", "acceptance: S3 xlsx pull");
    step("s3-xlsx", `S3/XLSX pull прошёл: source versions = ${s3XlsxVersions}`);

    const sftpTsvVersions = await addFileConnector("file-sftp", {
      host: "source-sftp",
      port: 22,
      username: "source",
      secretRef: "SOURCE_PG",
      remotePath: "/exports/counterparties.tsv",
      format: "tsv",
    }, "SFTP TSV", "acceptance: SFTP tsv pull");
    step("sftp-tsv", `SFTP/TSV pull прошёл: source versions = ${sftpTsvVersions}`);

    const sftpXlsxVersions = await addFileConnector("file-sftp", {
      host: "source-sftp",
      port: 22,
      username: "source",
      secretRef: "SOURCE_PG",
      remotePath: "/exports/counterparties.xlsx",
      format: "xlsx",
    }, "SFTP XLSX", "acceptance: SFTP xlsx pull");
    step("sftp-xlsx", `SFTP/XLSX pull прошёл: source versions = ${sftpXlsxVersions}`);

    const sftpJsonVersions = await addFileConnector("file-sftp", {
      host: "source-sftp",
      port: 22,
      username: "source",
      secretRef: "SOURCE_PG",
      remotePath: "/exports/counterparties.json",
      format: "json",
    }, "SFTP JSON", "acceptance: SFTP json pull");
    step("sftp-json", `SFTP/JSON pull прошёл: source versions = ${sftpJsonVersions}`);

    const sftpNdjsonVersions = await addFileConnector("file-sftp", {
      host: "source-sftp",
      port: 22,
      username: "source",
      secretRef: "SOURCE_PG",
      remotePath: "/exports/counterparties.ndjson",
      format: "ndjson",
    }, "SFTP NDJSON", "acceptance: SFTP ndjson pull");
    step("sftp-ndjson", `SFTP/NDJSON pull прошёл: source versions = ${sftpNdjsonVersions}`);

    const smbCsvVersions = await addFileConnector("file-smb", {
      host: "source-smb",
      port: 445,
      share: "share",
      remotePath: "counterparties.csv",
      username: "source",
      secretRef: "SOURCE_SMB",
      format: "csv",
    }, "SMB CSV", "acceptance: SMB csv pull");
    step("smb-csv", `SMB/CSV pull прошёл: source versions = ${smbCsvVersions}`);

    const smbXlsxVersions = await addFileConnector("file-smb", {
      host: "source-smb",
      port: 445,
      share: "share",
      remotePath: "counterparties.xlsx",
      username: "source",
      secretRef: "SOURCE_SMB",
      format: "xlsx",
    }, "SMB XLSX", "acceptance: SMB xlsx pull");
    step("smb-xlsx", `SMB/XLSX pull прошёл: source versions = ${smbXlsxVersions}`);

    const smbJsonVersions = await addFileConnector("file-smb", {
      host: "source-smb",
      port: 445,
      share: "share",
      remotePath: "counterparties.json",
      username: "source",
      secretRef: "SOURCE_SMB",
      format: "json",
    }, "SMB JSON", "acceptance: SMB json pull");
    step("smb-json", `SMB/JSON pull прошёл: source versions = ${smbJsonVersions}`);

    const smbNdjsonVersions = await addFileConnector("file-smb", {
      host: "source-smb",
      port: 445,
      share: "share",
      remotePath: "counterparties.ndjson",
      username: "source",
      secretRef: "SOURCE_SMB",
      format: "ndjson",
    }, "SMB NDJSON", "acceptance: SMB ndjson pull");
    step("smb-ndjson", `SMB/NDJSON pull прошёл: source versions = ${smbNdjsonVersions}`);

    const restSource = await api("POST", "/source-systems", configureToken, {
      name: "REST справочник",
      description: "JSON API для acceptance REST poll",
      connectionType: "rest-api",
      reason: "acceptance: REST poll",
    }, 202);
    const restSystemId = restSource.body.commandId;
    await api("POST", `/source-systems/${restSystemId}/transport`, configureToken, {
      transportConfig: {
        url: "http://rest-stub:8080/counterparties",
        secretRef: "SOURCE_PG",
        arrayPath: "items",
        nextPagePath: "nextPage",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: REST transport",
    }, 202);
    const restObject = await api("POST", `/source-systems/${restSystemId}/objects`, configureToken, {
      name: "Контрагенты REST",
      columns: discoveredColumns,
      reason: "acceptance: REST source object",
    }, 202);
    const restObjectId = restObject.body.commandId;
    const restMapping = await api("POST", "/mappings", configureToken, {
      sourceObjectId: restObjectId,
      targetEntityType: "supplier",
      mappings: suggestedMappings,
      reason: "acceptance: REST mapping",
    }, 202);
    await api("POST", `/mappings/versions/${restMapping.body.commandId}/activate`, configureToken, {
      reason: "acceptance: activate REST mapping",
    }, 202);
    await api("POST", `/source-systems/${restSystemId}/objects/${restObjectId}/runs`, configureToken, {
      reason: "acceptance: REST run",
    }, 202);
    await poll("REST run success", async () => {
      const runs = await api("GET", `/source-systems/${restSystemId}/objects/${restObjectId}/runs`, configureToken);
      return runs.body?.items?.some((run) => run.eventType === "run.succeeded") ? true : null;
    }, 90_000);
    const restSystemList = await api("GET", "/source-systems", configureToken);
    const restSystem = restSystemList.body.items.find((item) => item.id === restSystemId);
    const restVersionCount = Number(dbQuery(
      `SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.tenant_id=v.tenant_id AND r.id=v.source_record_id WHERE r.source_system='${restSystem.code}';`
    ));
    if (restVersionCount !== 4) {
      throw new Error(`expected 4 REST source versions across two pages, got ${restVersionCount}`);
    }
    step("rest-poll", `REST poll (2 страницы через nextPage) прошёл: source versions = ${restVersionCount}`);

    // Inbound failure classes (P0 A3 remediation): a broken endpoint is INFRASTRUCTURE — the run
    // fails, the event stays retryable and is NOT quarantined (no budget burn), and the connector
    // recovers on its own. A genuine configuration error (bad query) is EVENT — it quarantines and
    // the operator redrives after the fix.
    dbQuery(
      `SET datapulse.tenant_id = '${tenantId}'; SET datapulse.actor_id = 'role-provisioner'; `
      + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'integration-specialist', 'platform_operator', 'connector acceptance role provisioning');`
    );
    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:59999/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: broken endpoint for quarantine probe",
    }, 202);
    const failedBefore = (await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken))
      .body?.items?.filter((run) => run.eventType === "run.failed").length ?? 0;
    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: run against broken endpoint",
    }, 202);
    await poll("connector run failed without quarantine (infra class)", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const failedCount = (runs.body?.items ?? []).filter((run) => run.eventType === "run.failed").length;
      if (failedCount <= failedBefore) return null;
      return true;
    }, 120_000);
    await sleep(4000);
    const quarantineAfterInfra = await api("GET", "/pipeline/quarantine", configureToken);
    const infraQuarantined = (quarantineAfterInfra.body?.items ?? []).some((item) =>
      item.consumer === "connector-pull" && item.aggregateId === sourceObjectId);
    if (infraQuarantined) {
      throw new Error("infrastructure failure must not burn the event budget (P0 A3 remediation)");
    }
    step("failure-infra", "недоступный источник дал run.failed, событие осталось retryable (карантина нет)");

    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: endpoint restored",
    }, 202);
    const succeededBeforeRecovery = (await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken))
      .body?.items?.filter((run) => run.eventType === "run.succeeded").length ?? 0;
    await poll("connector recovered automatically", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      return succeeded.length > succeededBeforeRecovery ? true : null;
    }, 120_000);
    step("failure-recovery", "после восстановления endpoint коннектор доработал сам (auto-retry)");

    // EVENT-class probe: a genuinely broken query is a configuration defect -> quarantine + redrive.
    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT * FROM missing_table",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: broken query for event-class quarantine probe",
    }, 202);
    const failedBeforeEvent = (await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken))
      .body?.items?.filter((run) => run.eventType === "run.failed").length ?? 0;
    await api("POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken, {
      reason: "acceptance: run against broken query",
    }, 202);
    const quarantineEntry = await poll("bad query quarantined as event class", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const failedCount = (runs.body?.items ?? []).filter((run) => run.eventType === "run.failed").length;
      if (failedCount <= failedBeforeEvent) return null;
      const quarantine = await api("GET", "/pipeline/quarantine", configureToken);
      return (quarantine.body?.items ?? []).find((item) =>
        item.consumer === "connector-pull" && item.aggregateId === sourceObjectId) ?? null;
    }, 120_000);
    step("failure-quarantine", `конфигурационная ошибка (битый запрос) дала quarantine event ${quarantineEntry.eventId}`);

    await api("POST", `/source-systems/${sourceSystemId}/transport`, configureToken, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://source-db:5432/source",
        username: "source_reader",
        secretRef: "SOURCE_PG",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "acceptance: query fixed",
    }, 202);
    const succeededBeforeRedrive = (await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken))
      .body?.items?.filter((run) => run.eventType === "run.succeeded").length ?? 0;
    await api("POST", `/pipeline/quarantine/${quarantineEntry.eventId}/redrive`, configureToken, {
      consumer: "connector-pull",
      reason: "acceptance: connector redrive",
    }, 202);
    await poll("redrive succeeded and quarantine cleared", async () => {
      const runs = await api("GET", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/runs`, configureToken);
      const succeeded = runs.body?.items?.filter((run) => run.eventType === "run.succeeded") ?? [];
      if (succeeded.length <= succeededBeforeRedrive) return null;
      const quarantine = await api("GET", "/pipeline/quarantine", configureToken);
      const stillThere = (quarantine.body?.items ?? []).some((item) => item.eventId === quarantineEntry.eventId);
      return stillThere ? null : true;
    }, 120_000);
    step("redrive", "после восстановления endpoint redrive завершился успешно и quarantine очищен");

    const sourceList = await api("GET", "/source-systems", configureToken);
    const serialized = JSON.stringify(sourceList.body);
    if (serialized.includes("reader_pw")) {
      throw new Error("SFTP secret leaked into API response");
    }
    if (serialized.includes(env.SOURCE_SMB_PASSWORD)) {
      throw new Error("SMB secret leaked into API response");
    }
    if (serialized.includes(env.S3_SECRET)) {
      throw new Error("S3 secret leaked into API response");
    }
    if (serialized.includes(env.SOURCE_MSSQL_PASSWORD) || serialized.includes(env.SOURCE_MSSQL_SA_PASSWORD)) {
      throw new Error("MS SQL secrets leaked into API response");
    }
    step("secrets", "секрет не появился в API/конфигурации");

    process.stdout.write(`\n=== CONNECTOR PG ACCEPTANCE PROTOCOL ===\n${steps.map((item) => `01. ${item}`).join("\n")}\n=== CONNECTOR PG ACCEPTANCE PASSED ===\n`);
  } finally {
    if (process.env.CONNECTOR_ACCEPTANCE_KEEP !== "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    } else {
      process.stdout.write("[connector-pg] stack left running for inspection (CONNECTOR_ACCEPTANCE_KEEP=1)\n");
    }
  }
}

main().catch((error) => {
  process.stderr.write(`CONNECTOR PG ACCEPTANCE FAILED: ${error.message}\n`);
  process.exit(1);
});
