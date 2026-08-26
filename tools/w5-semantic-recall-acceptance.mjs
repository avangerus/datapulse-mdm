// R1.0/P4 — W5 semantic recall acceptance on the PROPOSED pgvector stack (T24):
// a typo duplicate with a DIFFERENT blocking-key value is missed by keys but
// recalled by the local ANN layer and lands in the steward queue with a
// semantic-similarity explanation. Negative: the embedding provider performs no
// external network calls.
//
// Run: node tools/w5-semantic-recall-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-w5";
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-w5-jwks-"));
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
  SEMANTIC_RECALL_ENABLED: "true",
};

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[w5] ${name}: ${detail}\n`);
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
  const body = `${base64url(JSON.stringify({ alg: "RS256", kid: "e2e", typ: "JWT" }))}.${base64url(JSON.stringify(payload))}`;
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

const supplierModel = {
  apiVersion: "datapulse.io/v2",
  domain: "procurement",
  entityType: "supplier",
  version: 1,
  attributes: [
    { name: "legalName", type: "text", required: true, classification: "internal", searchable: true, semanticTags: ["legal-name"] },
    { name: "taxId", type: "text", required: true, classification: "confidential", semanticTags: ["inn"] },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
      { id: "legalNameSemantic", version: 1, kind: "semantic-similarity", weight: 150 },
    ],
    decision: { autoMatchAt: 150, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: {
    legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" },
    taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" },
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
    domainLabel: "Поставщики",
    singularLabel: "Поставщик",
    pluralLabel: "Поставщики",
    titleAttribute: "legalName",
    listAttributes: ["legalName", "taxId"],
  },
};

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "datapulse-w5-"));
  const initDir = join(scratch, "migrations");
  mkdirSync(initDir, { recursive: true });
  for (const name of readdirSync(join(root, "database", "migrations"))) {
    if (/^V\d{4}__.+\.sql$/.test(name) || name === "Z999__runtime_role.sh") {
      copyFileSync(join(root, "database", "migrations", name), join(initDir, name));
    }
  }
  for (const name of readdirSync(join(root, "tools", "w5", "migrations"))) {
    copyFileSync(join(root, "tools", "w5", "migrations", name), join(initDir, name));
  }
  const override = join(scratch, "compose.vector.yaml");
  writeFileSync(override, [
    "services:",
    "  database:",
    "    image: pgvector/pgvector:pg18",
    "    healthcheck:",
    "      test: [\"CMD-SHELL\", \"pg_isready -h 127.0.0.1 -U postgres -d datapulse && psql -U postgres -d datapulse -Atc \\\"SELECT 1 FROM pg_authid WHERE rolname='app_runtime'\\\" | grep -q 1\"]",
    "      interval: 5s",
    "      timeout: 3s",
    "      retries: 20",
    "      start_period: 10s",
    "    volumes:",
    `      - ${initDir.replace(/\\/g, "/")}:/docker-entrypoint-initdb.d:ro`,
    "  application:",
    "    environment:",
    "      SEMANTIC_RECALL_ENABLED: \"true\"",
  ].join("\n"));
  const files = [
    "-f", join(root, "deploy", "compose.yaml"),
    "-f", join(root, "deploy", "compose.e2e.yaml"),
    "-f", override,
  ];
  const dbQueryLocal = (sql) => capture("docker", [
    "compose", "-p", project, ...files, "exec", "-T", "database",
    "psql", "-U", "postgres", "-d", "datapulse", "-Atc", sql,
  ]);
  try {
    if (process.env.W5_NO_BUILD !== "1") {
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

    const modelToken = mintToken("model-designer", "mdm:model mdm:read");
    const stewardToken = mintToken("steward-sergey", "mdm:model mdm:steward mdm:read mdm:change");
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");

    await api("POST", "/models", modelToken, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", modelToken, { baseVersion: 1, reason: "w5: модель с semantic-similarity" }, 202);
    step("model", "модель supplier опубликована с признаком semantic-similarity (weight 150)");

    for (const [externalId, legalName, taxId] of [
      ["s-1", "ООО Альфа Трейд", "7707083893"],
      ["s-2", "ООО Алфа Трейд", "7707083894"],
    ]) {
      await api("POST", "/source-records", ingestToken, {
        sourceSystem: "crm",
        sourceEntityType: "supplier",
        externalId,
        schemaVersion: 1,
        payload: { legalName, taxId },
        checksum: checksumOf({ legalName, taxId }),
      }, 202);
    }
    step("ingest", "два контрагента: «Альфа Трейд» и typo-дубль «Алфа Трейд» с ДРУГИМ ИНН (блокирующий ключ не сработает)");

    const embeddingCount = await poll("embeddings upserted", async () => {
      const count = Number(dbQueryLocal(
        `SELECT count(*) FROM mdm_data.embedding WHERE tenant_id = '${tenantId}' AND model_id = 'dp-ngram-v1'`,
      ));
      return count >= 2 ? count : null;
    });
    step("vectors", `ANN-слой получил эмбеддинги обеих записей (${embeddingCount} векторов, модель dp-ngram-v1)`);

    const matchCase = await poll("semantic recall match case", async () => {
      const cases = await api("GET", "/match-cases?entityType=supplier&status=open&pageSize=50", stewardToken);
      return (cases.body?.items ?? []).length > 0 ? cases.body.items[0] : null;
    });
    const detail = await api("GET", `/match-cases/${matchCase.matchCaseId}`, stewardToken);
    const explanations = detail.body?.explanations ?? [];
    const semantic = explanations.find((entry) =>
      entry.kind === "semantic-similarity" || String(entry.ruleId).includes("Semantic"));
    if (semantic === undefined) {
      throw new Error(`semantic-similarity explanation missing: ${JSON.stringify(explanations)}`);
    }
    step("recall", `ANN нашёл typo-дубль мимо блокирующего ключа; объяснение: ${semantic.ruleId} (${semantic.feature ?? semantic.kind ?? "semantic-similarity"})`);

    // Negative: the Community embedding provider is purely local (no network imports).
    const providerSource = readFileSync(
      join(root, "backend", "integrations", "src", "main", "java", "io", "datapulse", "integrations", "internal", "NgramHashEmbedding.java"),
      "utf8",
    );
    for (const banned of ["java.net.http", "java.net.Socket", "okhttp", "apache.http", "HttpURLConnection"]) {
      if (providerSource.includes(banned)) throw new Error(`embedding provider must not use network: ${banned}`);
    }
    step("local-only", "negative: embedding-провайдер не содержит сетевых импортов (данные не покидают контур)");

    process.stdout.write("\n=== W5 SEMANTIC RECALL ACCEPTANCE PROTOCOL ===\n");
    for (const entry of steps) process.stdout.write(`${entry}\n`);
    process.stdout.write("=== W5 SEMANTIC RECALL ACCEPTANCE PASSED ===\n");
  } finally {
    if (process.env.W5_KEEP === "1") {
      spawnSync("docker", ["compose", "-p", project, ...files, "logs", "--tail", "40"], { stdio: "inherit", cwd: root, env });
    } else {
      spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root, env });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`W5 SEMANTIC RECALL ACCEPTANCE FAILED: ${error.stack ?? error}\n`);
  process.exit(1);
});
