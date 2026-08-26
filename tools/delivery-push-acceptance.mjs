// Executable proof of the P3-C1 managed push delivery wave:
//   published golden records -> validated snapshot -> JDBC-write into a consumer-owned
//   PostgreSQL replica (upsert by entity_id, allowlist enforced) and file export to S3
//   (NDJSON + manifest with SHA-256), plus failure/redrive and secrets negative probes.
//
// Run: node tools/delivery-push-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-push";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
  "-f", join(root, "deploy", "compose.connector.yaml"),
  "-f", join(root, "deploy", "compose.push.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();
const CONSUMER_SUB = "service-account-push";
const s3Secret = `datapulse-s3-secret-${randomUUID().replaceAll("-", "")}`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-push-jwks-"));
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
  S3_SECRET: s3Secret,
  CONSUMER_DB_PASSWORD: "cdb_pw",
  CONSUMER_PG_PASSWORD: "replica_pw",
  CONSUMER_SFTP_PASSWORD: "csf_pw",
  CONSUMER_MSSQL_SA_PASSWORD: `S4_${randomUUID().replaceAll("-", "")}`,
  CONSUMER_MSSQL_PASSWORD: "replica_pw",
  CONSUMER_SMB_PASSWORD: "csmb_pw",
  // The S3 channel uses the same MinIO root identity as the acceptance MinIO server.
  CONSUMER_S3_PASSWORD: s3Secret,
  OIDC_ISSUER_URI: issuer,
  E2E_JWKS_DIR: jwksDir,
};

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[push] ${name}: ${detail}\n`);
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

function captureRaw(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: root, env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout;
}

function captureBuffer(command, args) {
  const result = spawnSync(command, args, { cwd: root, env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout;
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
  const signature = Buffer.from(
    sign("sha256", Buffer.from(`${header}.${claims}`), privateKey),
  ).toString("base64url");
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

function consumerQuery(sql) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "consumer-db",
    "psql", "-U", "replica_owner", "-d", "replica", "-Atc", sql,
  ]);
}

function consumerMssqlQuery(sql) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "consumer-mssql",
    "/bin/sh", "-c",
    `/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -C -b -d replica -h -1 -W -Q "SET NOCOUNT ON; ${sql}"`,
  ]);
}

function mcCapture(args) {
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "source-s3-init", "mc", ...args,
  ]);
}

function mcCaptureRaw(args) {
  const result = spawnSync("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "source-s3-init", "mc", ...args,
  ], { encoding: "utf8", cwd: root, env });
  if (result.status !== 0) throw new Error(`mc ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout;
}

async function findExports(listingFn, dataExtension, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastListing = "";
  while (Date.now() < deadline) {
    lastListing = listingFn();
    const names = lastListing.split("\n").map((line) => line.trim().split(/\s+/u).pop() ?? "");
    const dataName = names.find((name) => name.endsWith(dataExtension));
    const manifestName = names.find((name) => name.endsWith(".manifest.json"));
    if (dataName && manifestName) return { dataName, manifestName };
    await sleep(1000);
  }
  throw new Error(`expected ${dataExtension} data and .manifest.json in export listing, got: ${lastListing}`);
}

function adminGrantRole(subject, role) {
  const dsn = `postgresql://app_admin:${env.APP_ADMIN_DB_PASSWORD}@127.0.0.1:5432/datapulse`;
  return capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "database",
    "psql", "-tA", dsn, "-c",
    `SET datapulse.tenant_id = '${tenantId}'; SET datapulse.actor_id = 'role-provisioner'; `
    + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${subject}', '${role}', 'push acceptance role provisioning')`,
  ]);
}

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};

function checksumOf(payload) {
  return createHash("sha256").update(canonical(payload)).digest("hex");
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

const supplierRows = [
  { externalId: "1", legalName: "ООО Альфа Трейд", taxId: "7707083893", registrationNumber: "RG-1" },
  { externalId: "2", legalName: "ООО Бета Логистика", taxId: "7707083894", registrationNumber: "RG-2" },
  { externalId: "3", legalName: "ООО Гамма Снаб", taxId: "7707083895", registrationNumber: "RG-3" },
];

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
    step("compose", "стек datapulse-push поднят (database, application, web, oidc-stub, source-sftp, source-s3, consumer-db, consumer-mssql, consumer-smb)");

    await poll("compose health", () => {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"]);
      const services = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      const healthy = byName.get("database")?.Health === "healthy"
        && byName.get("application")?.Health === "healthy"
        && byName.get("source-db")?.Health === "healthy"
        && byName.get("source-s3-init")?.Health === "healthy"
        && byName.get("consumer-db")?.Health === "healthy"
        && byName.get("consumer-mssql")?.Health === "healthy"
        && byName.get("consumer-smb")?.Health === "healthy";
      return healthy ? true : null;
    });
    run("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "consumer-mssql",
      "/bin/sh", "-c",
      `/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -C -b -i /init/init.sql || /opt/mssql-tools/bin/sqlcmd -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -b -i /init/init.sql`,
    ]);
    step("mssql-schema", "схема consumer-mssql создана (consumer_supplier + replica_writer)");
    const psLines = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"])
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const webService = psLines.find((service) => service.Service === "web");
    webPort = String(webService?.Publishers?.find((publisher) => publisher.TargetPort === 8080)?.PublishedPort ?? "8080");

    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const deliveryToken = mintToken("delivery-admin", "mdm:delivery-admin mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:steward mdm:read mdm:change");
    const executorToken = mintToken("steward-vera", "mdm:steward mdm:read mdm:change");
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");
    const consumerToken = mintToken(CONSUMER_SUB, "mdm:consume");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "публикация модели supplier для push-теста" }, 202);
    step("model", "модель supplier опубликована");

    for (const row of supplierRows) {
      const payload = { legalName: row.legalName, taxId: row.taxId, registrationNumber: row.registrationNumber };
      await api("POST", "/source-records", ingestToken, {
        sourceSystem: "crm",
        sourceEntityType: "supplier",
        externalId: row.externalId,
        schemaVersion: 1,
        payload,
        checksum: checksumOf(payload),
      }, 202);
    }
    step("ingest", "3 записи контрагентов приняты через ingestion-контракт");

    const entities = await poll("golden records after matching", async () => {
      const found = [];
      for (const row of supplierRows) {
        const list = await api("GET", `/entities/supplier?externalId=${row.externalId}`, stewardToken);
        if (list.body?.items?.length === 0) return null;
        found.push(list.body.items[0]);
      }
      return found;
    }, 120_000);
    step("golden", `создано ${entities.length} мастер-записей supplier`);

    adminGrantRole("steward-sergey", "data_steward");
    adminGrantRole("steward-vera", "data_steward");
    for (const entity of entities) {
      await api("POST", `/entities/supplier/${entity.entityId}/approvals`, stewardToken, {
        event: "publish",
        baseVersion: entity.version,
        reason: "согласовано стюардом",
      }, 202);
      await api("POST", `/entities/supplier/${entity.entityId}/lifecycle`, executorToken, {
        event: "publish",
        baseVersion: entity.version,
        reason: "публикация контрагента после согласования",
      }, 202);
    }
    const publishedCount = await poll("all golden records published", async () => {
      const count = Number(dbQuery(
        `SELECT count(*) FROM mdm_audit.publication_decision WHERE tenant_id = '${tenantId}' AND decision = 'PUBLISH'`,
      ));
      return count >= 3 ? count : null;
    }, 90_000);
    step("publish", `опубликовано ${publishedCount} мастер-записей (решения в publication_decision)`);

    const consumer = await api("POST", "/delivery/consumers", deliveryToken, {
      iss: issuer,
      sub: CONSUMER_SUB,
      displayName: "Push-потребитель",
    }, 202);
    const consumerId = consumer.body.commandId;
    const subscription = await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, deliveryToken, {
      entityType: "supplier",
      targetFreshnessSeconds: 3600,
      fieldAllowlist: ["/legalName", "/taxId"],
    }, 202);
    const subscriptionId = subscription.body.commandId;
    step("subscription", `подписка ${subscriptionId} создана с allowlist legalName/taxId`);

    const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, consumerToken, {}, 202);
    const snapshotId = build.body.commandId;
    const manifest = await poll("snapshot READY", async () => {
      const current = await api("GET", `/delivery/snapshots/${snapshotId}`, consumerToken);
      return current.body?.state === "READY" ? current.body : null;
    }, 90_000);
    if (manifest.itemCount !== 3) throw new Error(`expected 3 snapshot items, got ${manifest.itemCount}`);
    step("snapshot", `снимок ${snapshotId} готов: ${manifest.itemCount} записей, allowlist применён`);

    // ---- JDBC-write channel ------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "jdbc-write",
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://consumer-db:5432/replica",
        username: "replica_writer",
        secretRef: "CONSUMER_PG",
        targetTable: "consumer_supplier",
      },
      reason: "acceptance: jdbc-write channel",
    }, 202);
    step("channel-jdbc", "канал JDBC-write сохранён (пароль только secretRef)");

    await poll("jdbc push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const replicaRows = Number(consumerQuery("SELECT count(*) FROM consumer_supplier;"));
    if (replicaRows !== 3) throw new Error(`expected 3 consumer rows, got ${replicaRows}`);
    const payloads = consumerQuery("SELECT payload FROM consumer_supplier ORDER BY entity_id;")
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    for (const payload of payloads) {
      if (payload["legalName"] === undefined || payload["taxId"] === undefined) {
        throw new Error(`allowlisted fields missing: ${JSON.stringify(payload)}`);
      }
      if (payload["registrationNumber"] !== undefined) {
        throw new Error(`field outside allowlist leaked into consumer replica: ${JSON.stringify(payload)}`);
      }
    }
    step("jdbc-write", `JDBC-write прошёл: ${replicaRows} строк, allowlist не пропустил registrationNumber`);

    await api("POST", `/delivery/subscriptions/${subscriptionId}/push`, deliveryToken, {
      reason: "acceptance: повторная доставка (upsert)",
    }, 202);
    await poll("second jdbc push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" && (channel.body?.lastAttempts ?? []).length >= 2
        ? channel.body : null;
    }, 60_000);
    const replicaRowsAfterRedrive = Number(consumerQuery("SELECT count(*) FROM consumer_supplier;"));
    if (replicaRowsAfterRedrive !== 3) {
      throw new Error(`upsert idempotency violated: ${replicaRows} -> ${replicaRowsAfterRedrive}`);
    }
    step("jdbc-redrive", `повторная доставка не создала дублей: строк осталось ${replicaRowsAfterRedrive}`);

    // ---- JDBC-write channel (MS SQL Server) ------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "jdbc-write",
      transportConfig: {
        jdbcUrl: "jdbc:sqlserver://consumer-mssql:1433;databaseName=replica;encrypt=true;trustServerCertificate=true",
        username: "replica_writer",
        secretRef: "CONSUMER_MSSQL",
        targetTable: "consumer_supplier",
      },
      reason: "acceptance: jdbc-write mssql channel",
    }, 202);
    step("channel-jdbc-mssql", "канал JDBC-write (MS SQL) сохранён (пароль только secretRef)");

    await poll("mssql jdbc push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const mssqlRows = Number(consumerMssqlQuery("SELECT count(*) FROM consumer_supplier;"));
    if (mssqlRows !== 3) throw new Error(`expected 3 consumer rows in MS SQL, got ${mssqlRows}`);
    const mssqlAllowlistLeak = Number(consumerMssqlQuery(
      "SELECT count(*) FROM consumer_supplier WHERE payload LIKE N'%registrationNumber%';"
    ));
    if (mssqlAllowlistLeak !== 0) {
      throw new Error(`allowlist leak into MS SQL consumer replica: ${mssqlAllowlistLeak} rows`);
    }
    const mssqlAllowlistPresent = Number(consumerMssqlQuery(
      "SELECT count(*) FROM consumer_supplier WHERE payload LIKE N'%legalName%' AND payload LIKE N'%taxId%';"
    ));
    if (mssqlAllowlistPresent !== 3) {
      throw new Error(`allowlisted fields missing in MS SQL replica: ${mssqlAllowlistPresent}`);
    }
    step("jdbc-write-mssql", `JDBC-write (MS SQL) прошёл: ${mssqlRows} строк, allowlist не пропустил registrationNumber`);

    await api("POST", `/delivery/subscriptions/${subscriptionId}/push`, deliveryToken, {
      reason: "acceptance: повторная доставка в MS SQL (upsert)",
    }, 202);
    await poll("second mssql jdbc push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" && (channel.body?.lastAttempts ?? []).length >= 2
        ? channel.body : null;
    }, 60_000);
    const mssqlRowsAfterRedrive = Number(consumerMssqlQuery("SELECT count(*) FROM consumer_supplier;"));
    if (mssqlRowsAfterRedrive !== 3) {
      throw new Error(`MS SQL upsert idempotency violated: ${mssqlRows} -> ${mssqlRowsAfterRedrive}`);
    }
    step("jdbc-redrive-mssql", `повторная доставка в MS SQL не создала дублей: строк осталось ${mssqlRowsAfterRedrive}`);

    // ---- S3 NDJSON channel --------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-s3",
      transportConfig: {
        endpoint: "http://source-s3:9000",
        region: "us-east-1",
        bucket: "counterparties",
        objectKey: "exports/supplier",
        accessKey: "datapulse",
        secretRef: "CONSUMER_S3",
      },
      format: "ndjson",
      reason: "acceptance: s3 ndjson channel",
    }, 202);
    step("channel-s3", "канал S3/NDJSON сохранён");

    const s3Channel = await poll("s3 push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const { dataName, manifestName } = await findExports(
      () => mcCapture(["ls", "local/counterparties/exports/supplier/"]), ".ndjson");
    const dataRaw = mcCaptureRaw(["cat", `local/counterparties/exports/supplier/${dataName}`]);
    const manifestText = mcCapture(["cat", `local/counterparties/exports/supplier/${manifestName}`]);
    const manifestJson = JSON.parse(manifestText);
    const dataLines = dataRaw.split("\n").filter(Boolean);
    if (dataLines.length !== 3) throw new Error(`expected 3 NDJSON lines, got ${dataLines.length}`);
    if (manifestJson.itemCount !== 3
        || manifestJson.byteCount !== Buffer.byteLength(dataRaw, "utf8")
        || manifestJson.sha256 !== createHash("sha256").update(Buffer.from(dataRaw, "utf8")).digest("hex")) {
      throw new Error(`manifest mismatch: ${manifestText}`);
    }
    for (const line of dataLines) {
      const row = JSON.parse(line);
      if (row.data["registrationNumber"] !== undefined) {
        throw new Error(`allowlist leak into S3 export: ${line}`);
      }
    }
    step("s3-export", `S3/NDJSON выгрузка прошла: ${dataLines.length} строк, sha256 совпал с манифестом, allowlist соблюдён`);

    // ---- SFTP push channel ---------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-sftp",
      transportConfig: {
        host: "source-sftp",
        port: 22,
        username: "consumer",
        secretRef: "CONSUMER_SFTP",
        remotePath: "/outbound",
      },
      format: "csv",
      reason: "acceptance: sftp csv channel",
    }, 202);
    step("channel-sftp", "канал SFTP/CSV сохранён");

    await poll("sftp push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const { dataName: sftpDataName, manifestName: sftpManifestName } = await findExports(
      () => capture("docker", [
        "compose", "-p", project, ...files, "exec", "-T", "source-sftp",
        "/bin/sh", "-c", "ls -1 /home/consumer/outbound",
      ]), ".csv");
    const sftpDataRaw = captureRaw("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-sftp",
      "/bin/sh", "-c", `cat /home/consumer/outbound/${sftpDataName}`,
    ]);
    const sftpManifestText = capture("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-sftp",
      "/bin/sh", "-c", `cat /home/consumer/outbound/${sftpManifestName}`,
    ]);
    const sftpManifest = JSON.parse(sftpManifestText);
    const sftpLines = sftpDataRaw.split("\n").filter((line) => line.trim() !== "");
    if (sftpLines.length !== 4) {
      throw new Error(`expected header + 3 rows in SFTP CSV, got ${sftpLines.length} lines`);
    }
    if (sftpManifest.itemCount !== 3
        || sftpManifest.format !== "csv"
        || sftpManifest.byteCount !== Buffer.byteLength(sftpDataRaw, "utf8")
        || sftpManifest.sha256 !== createHash("sha256").update(Buffer.from(sftpDataRaw, "utf8")).digest("hex")) {
      throw new Error(`sftp manifest mismatch: ${sftpManifestText}`);
    }
    if (sftpDataRaw.includes("registrationNumber")) {
      throw new Error(`allowlist leak into SFTP export: ${sftpDataRaw}`);
    }
    step("sftp-push", `SFTP/CSV доставка прошла: ${sftpLines.length - 1} записей, манифест sha256 совпал, allowlist соблюдён`);

    // ---- SMB push channel ----------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-smb",
      transportConfig: {
        host: "consumer-smb",
        port: 445,
        share: "share",
        remotePath: "outbound",
        username: "consumer",
        secretRef: "CONSUMER_SMB",
      },
      format: "csv",
      reason: "acceptance: smb csv channel",
    }, 202);
    step("channel-smb", "канал SMB/CSV сохранён");

    await poll("smb push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const { dataName: smbDataName, manifestName: smbManifestName } = await findExports(
      () => capture("docker", [
        "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
        "/bin/sh", "-c", "ls -1 /exports/outbound",
      ]), ".csv");
    const smbDataRaw = captureRaw("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
      "/bin/sh", "-c", `cat /exports/outbound/${smbDataName}`,
    ]);
    const smbManifestText = capture("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
      "/bin/sh", "-c", `cat /exports/outbound/${smbManifestName}`,
    ]);
    const smbManifest = JSON.parse(smbManifestText);
    const smbLines = smbDataRaw.split("\n").filter((line) => line.trim() !== "");
    if (smbLines.length !== 4) {
      throw new Error(`expected header + 3 rows in SMB CSV, got ${smbLines.length} lines`);
    }
    if (smbManifest.itemCount !== 3
        || smbManifest.format !== "csv"
        || smbManifest.byteCount !== Buffer.byteLength(smbDataRaw, "utf8")
        || smbManifest.sha256 !== createHash("sha256").update(Buffer.from(smbDataRaw, "utf8")).digest("hex")) {
      throw new Error(`smb manifest mismatch: ${smbManifestText}`);
    }
    if (smbDataRaw.includes("registrationNumber")) {
      throw new Error(`allowlist leak into SMB export: ${smbDataRaw}`);
    }
    step("smb-push", `SMB/CSV доставка прошла: ${smbLines.length - 1} записей, манифест sha256 совпал, allowlist соблюдён`);

    // ---- SMB XLSX channel ---------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-smb",
      transportConfig: {
        host: "consumer-smb",
        port: 445,
        share: "share",
        remotePath: "outbound",
        username: "consumer",
        secretRef: "CONSUMER_SMB",
      },
      format: "xlsx",
      reason: "acceptance: smb xlsx channel",
    }, 202);
    step("channel-smb-xlsx", "канал SMB/XLSX сохранён");

    await poll("smb xlsx push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const { dataName: smbXlsxDataName, manifestName: smbXlsxManifestName } = await findExports(
      () => capture("docker", [
        "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
        "/bin/sh", "-c", "ls -1 /exports/outbound",
      ]), ".xlsx");
    const smbXlsxDataRaw = captureBuffer("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
      "/bin/sh", "-c", `cat /exports/outbound/${smbXlsxDataName}`,
    ]);
    const smbXlsxManifestText = capture("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "consumer-smb",
      "/bin/sh", "-c", `cat /exports/outbound/${smbXlsxManifestName}`,
    ]);
    const smbXlsxManifest = JSON.parse(smbXlsxManifestText);
    if (smbXlsxDataRaw.subarray(0, 2).toString("latin1") !== "PK") {
      throw new Error(`exported smb xlsx is not a zip archive: ${smbXlsxDataRaw.subarray(0, 8).toString("latin1")}`);
    }
    if (smbXlsxManifest.itemCount !== 3
        || smbXlsxManifest.format !== "xlsx"
        || smbXlsxManifest.byteCount !== smbXlsxDataRaw.length
        || smbXlsxManifest.sha256 !== createHash("sha256").update(smbXlsxDataRaw).digest("hex")) {
      throw new Error(`smb xlsx manifest mismatch: ${smbXlsxManifestText}`);
    }
    step("smb-xlsx-push", `SMB/XLSX выгрузка прошла: PK-магик подтверждён, ${smbXlsxManifest.itemCount} записей, sha256 совпал с манифестом`);

    // ---- S3 XLSX channel ----------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-s3",
      transportConfig: {
        endpoint: "http://source-s3:9000",
        region: "us-east-1",
        bucket: "counterparties",
        objectKey: "exports/supplier-xlsx",
        accessKey: "datapulse",
        secretRef: "CONSUMER_S3",
      },
      format: "xlsx",
      reason: "acceptance: s3 xlsx channel",
    }, 202);
    step("channel-s3-xlsx", "канал S3/XLSX сохранён");

    await poll("s3 xlsx push succeeded", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    const { dataName: xlsxDataName, manifestName: xlsxManifestName } = await findExports(
      () => mcCapture(["ls", "local/counterparties/exports/supplier-xlsx/"]), ".xlsx");
    const xlsxDataRaw = captureBuffer("docker", [
      "compose", "-p", project, ...files, "exec", "-T", "source-s3-init",
      "mc", "cat", `local/counterparties/exports/supplier-xlsx/${xlsxDataName}`,
    ]);
    const xlsxManifestText = mcCapture(["cat", `local/counterparties/exports/supplier-xlsx/${xlsxManifestName}`]);
    const xlsxManifest = JSON.parse(xlsxManifestText);
    if (xlsxDataRaw.subarray(0, 2).toString("latin1") !== "PK") {
      throw new Error(`exported xlsx is not a zip archive: ${xlsxDataRaw.subarray(0, 8).toString("latin1")}`);
    }
    if (xlsxManifest.itemCount !== 3
        || xlsxManifest.format !== "xlsx"
        || xlsxManifest.byteCount !== xlsxDataRaw.length
        || xlsxManifest.sha256 !== createHash("sha256").update(xlsxDataRaw).digest("hex")) {
      throw new Error(`xlsx manifest mismatch: ${xlsxManifestText}`);
    }
    step("s3-xlsx", `S3/XLSX выгрузка прошла: PK-магик подтверждён, ${xlsxManifest.itemCount} записей, sha256 совпал с манифестом`);

    // ---- Failure/redrive ---------------------------------------------------------------
    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-s3",
      transportConfig: {
        endpoint: "http://source-s3:9999",
        region: "us-east-1",
        bucket: "counterparties",
        objectKey: "exports/supplier",
        accessKey: "datapulse",
        secretRef: "CONSUMER_S3",
      },
      format: "ndjson",
      reason: "acceptance: deliberately broken endpoint",
    }, 202);
    await poll("s3 push failed on broken endpoint", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "failed" ? channel.body : null;
    }, 60_000);
    step("failure", "недоступный endpoint дал FAILED и видимую ошибку канала");

    await api("POST", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken, {
      channelType: "file-s3",
      transportConfig: {
        endpoint: "http://source-s3:9000",
        region: "us-east-1",
        bucket: "counterparties",
        objectKey: "exports/supplier",
        accessKey: "datapulse",
        secretRef: "CONSUMER_S3",
      },
      format: "ndjson",
      reason: "acceptance: endpoint restored",
    }, 202);
    await api("POST", `/delivery/subscriptions/${subscriptionId}/push`, deliveryToken, {
      reason: "acceptance: manual redrive after failure",
    }, 202);
    await poll("s3 push succeeded after redrive", async () => {
      const channel = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
      return channel.body?.lastStatus === "succeeded" ? channel.body : null;
    }, 90_000);
    step("redrive", "после исправления endpoint ручной redrive завершился успешно");

    const channelView = await api("GET", `/delivery/subscriptions/${subscriptionId}/channel`, deliveryToken);
    const serialized = JSON.stringify(channelView.body);
    if (serialized.includes(env.CONSUMER_PG_PASSWORD) || serialized.includes(env.CONSUMER_S3_PASSWORD)
        || serialized.includes(env.CONSUMER_SFTP_PASSWORD) || serialized.includes(env.CONSUMER_MSSQL_PASSWORD)
        || serialized.includes(env.CONSUMER_MSSQL_SA_PASSWORD) || serialized.includes(env.CONSUMER_SMB_PASSWORD)) {
      throw new Error("channel secret leaked into API response");
    }
    step("secrets", "секреты каналов не появились в API");

    process.stdout.write(`\n=== DELIVERY PUSH ACCEPTANCE PROTOCOL ===\n${steps.map((item) => `01. ${item}`).join("\n")}\n=== DELIVERY PUSH ACCEPTANCE PASSED ===\n`);
  } finally {
    if (process.env.CONNECTOR_ACCEPTANCE_KEEP !== "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    } else {
      process.stdout.write("[push] stack left running for inspection (CONNECTOR_ACCEPTANCE_KEEP=1)\n");
    }
  }
}

main().catch((error) => {
  process.stderr.write(`DELIVERY PUSH ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
