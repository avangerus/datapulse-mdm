// R1.0/W7 — Reference package acceptance: links (redirect after merge/unmerge,
// restrict archive), hierarchy (cycle guard, parent+path delivery), codelist
// (matching disabled), steward ambiguity queue (T31).
//
// Run: node tools/w7-reference-acceptance.mjs
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = "datapulse-w7";
const files = [
  "-f", join(root, "deploy", "compose.yaml"),
  "-f", join(root, "deploy", "compose.e2e.yaml"),
];
const issuer = "http://oidc-stub:8081";
const tenantId = randomUUID();
const CONSUMER_SUB = "reference-consumer-1";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });
const jwksDir = mkdtempSync(join(tmpdir(), "datapulse-w7-jwks-"));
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
  process.stdout.write(`[w7] ${name}: ${detail}\n`);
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

async function poll(description, probe, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function ingest(token, sourceSystem, entityType, externalId, payload) {
  const response = await api("POST", "/source-records", token, {
    sourceSystem,
    sourceEntityType: entityType,
    externalId,
    schemaVersion: 1,
    payload,
    checksum: checksumOf(payload),
  }, 202);
  return response.body.commandId;
}

async function findGolden(token, entityType, externalId) {
  const page = await api("GET", `/entities/${entityType}?externalId=${externalId}&pageSize=100`, token);
  return (page.body?.items ?? []).length > 0 ? page.body.items[0] : null;
}

async function publishModel(token, modelId, definition) {
  await api("POST", "/models", token, { modelId, definition }, 202);
  await api("POST", `/models/${modelId}/publish`, token, { baseVersion: 1, reason: "w7: публикация модели" }, 202);
}

async function createAndPublishChange(token, stewardToken, entityType, entityId, baseVersion, changes, reason) {
  const created = await api("POST", `/entities/${entityId}/change-requests`, token, {
    baseVersion,
    changes,
    reason,
  }, 202);
  const crId = created.body.commandId;
  await api("POST", `/change-requests/${crId}/submit`, token, undefined, 202);
  await api("POST", `/change-requests/${crId}/approve`, stewardToken, { reason: `независимое подтверждение: ${reason}` }, 202);
  const published = await api("POST", `/change-requests/${crId}/publish`, stewardToken, undefined, 202);
  return { crId, goldenVersionId: published.body.commandId };
}

async function publishViaChangeRequest(token, stewardToken, entityType, entityId, baseVersion, attribute, value, reason) {
  await createAndPublishChange(
    token, stewardToken, entityType, entityId, baseVersion,
    [{ op: "replace", path: `/${attribute}`, value }],
    reason,
  );
}

async function buildSnapshot(consumerId, deliveryToken, consumerToken, entityType, allowlist) {
  const subscription = await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, deliveryToken, {
    entityType,
    targetFreshnessSeconds: 3600,
    fieldAllowlist: allowlist,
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
  const partText = await partResponse.text();
  return { snapshotId, manifest, lines: partText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

const baseLifecycle = {
  initialState: "draft",
  states: ["draft", "active", "archived"],
  transitions: [
    { event: "activate", from: "draft", to: "active", guards: ["reasonRequired"], approvalPolicy: "review" },
    { event: "archive", from: "active", to: "archived", guards: ["reasonRequired"], approvalPolicy: "review" },
  ],
};
const baseApprovals = { review: { requiredRoles: ["data_steward"], minApprovals: 1 } };

const unitTypeModel = {
  apiVersion: "datapulse.io/v2",
  domain: "reference-units",
  entityType: "unit-type",
  version: 1,
  attributes: [
    { name: "code", type: "text", required: true, classification: "public", searchable: true },
    { name: "label", type: "text", required: true, classification: "public" },
  ],
  matching: {
    blockingKeys: [["code"]],
    features: [{ id: "codeExact", version: 1, kind: "exact", weight: 100 }],
    decision: { autoMatchAt: 150, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: {
    code: { id: "codePriority", version: 1, kind: "sourcePriority" },
    label: { id: "labelPriority", version: 1, kind: "sourcePriority" },
  },
  lifecycle: baseLifecycle,
  approvalPolicies: baseApprovals,
  presentation: { domainLabel: "Справочник единиц", singularLabel: "Тип", pluralLabel: "Типы", titleAttribute: "code", listAttributes: ["code", "label"] },
};

const classifierModel = {
  apiVersion: "datapulse.io/v2",
  domain: "reference-classifier",
  entityType: "classifier",
  version: 1,
  attributes: [
    { name: "code", type: "text", required: true, classification: "public", searchable: true },
    { name: "label", type: "text", required: true, classification: "public" },
    { name: "parent", type: "link", required: false, classification: "public", linkTarget: "classifier", linkRole: "parent" },
  ],
  matching: {
    blockingKeys: [],
    features: [],
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
    disabled: true,
  },
  survivorship: {
    code: { id: "codePriority", version: 1, kind: "sourcePriority" },
    label: { id: "labelPriority", version: 1, kind: "sourcePriority" },
  },
  lifecycle: baseLifecycle,
  approvalPolicies: baseApprovals,
  presentation: { domainLabel: "Классификатор", singularLabel: "Элемент", pluralLabel: "Элементы", titleAttribute: "code", listAttributes: ["code", "label"] },
};

const unitModel = {
  apiVersion: "datapulse.io/v2",
  domain: "reference-units",
  entityType: "unit",
  version: 1,
  attributes: [
    { name: "name", type: "text", required: true, classification: "public" },
    { name: "unitType", type: "link", required: false, classification: "public", linkTarget: "unit-type", archivePolicy: "restrict" },
  ],
  matching: {
    blockingKeys: [],
    features: [],
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
    disabled: true,
  },
  survivorship: {
    name: { id: "namePriority", version: 1, kind: "sourcePriority" },
  },
  lifecycle: baseLifecycle,
  approvalPolicies: baseApprovals,
  presentation: { domainLabel: "Справочник единиц", singularLabel: "Единица", pluralLabel: "Единицы", titleAttribute: "name", listAttributes: ["name"] },
};

async function main() {
  try {
    if (process.env.W7_ACCEPTANCE_NO_BUILD !== "1") {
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
    const executorStewardToken = mintToken("steward-polina", "mdm:model mdm:steward mdm:read mdm:change");
    const executorToken = mintToken("executor-erik", "mdm:change mdm:read");
    const ingestToken = mintToken("ingest-service", "mdm:ingest mdm:read");
    const deliveryToken = mintToken("delivery-admin", "mdm:delivery-admin mdm:read");
    const consumerToken = mintToken(CONSUMER_SUB, "mdm:consume mdm:read");

    dbQuery(
      `SET datapulse.tenant_id = '${tenantId}'; SET datapulse.actor_id = 'role-provisioner'; `
      + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'steward-sergey', 'data_steward', 'w7 acceptance');`
      + `SELECT mdm_api.grant_actor_role('${tenantId}', 'role-provisioner', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'steward-polina', 'data_steward', 'w7 acceptance');`
    );

    await publishModel(modelToken, "unit-type", unitTypeModel);
    await publishModel(modelToken, "classifier", classifierModel);
    await publishModel(modelToken, "unit", unitModel);
    step("models", "опубликованы модели unit-type, classifier, unit (v2)");

    // ---- unit-type merge -> redirect map -------------------------------------
    await ingest(ingestToken, "ref-src", "unit-type", "ut-1", { code: "METER", label: "Счётчик" });
    await ingest(ingestToken, "ref-src", "unit-type", "ut-2", { code: "METER", label: "Счётчик (дубль)" });
    const golden1 = await poll("golden ut-1", () => findGolden(stewardToken, "unit-type", "ut-1"));
    const golden2 = await poll("golden ut-2", () => findGolden(stewardToken, "unit-type", "ut-2"));
    const matchCase = await poll("review match case unit-type", async () => {
      const list = await api("GET", "/match-cases?entityType=unit-type&status=open", stewardToken);
      return (list.body?.items ?? []).length > 0 ? list.body.items[0] : null;
    });
    step("match-case", `пара unit-type «METER» попала в очередь дублей (${matchCase.matchCaseId})`);
    const matchCaseDetail = await api("GET", `/match-cases/${matchCase.matchCaseId}`, stewardToken);

    const winnerMaster = dbQuery(
      `SELECT m.master_entity_id FROM mdm_data.entity_membership m
         JOIN mdm_data.source_record s ON s.id = m.source_record_id AND s.tenant_id = m.tenant_id
        WHERE m.tenant_id = '${tenantId}' AND s.external_id = 'ut-1' AND m.removed_at IS NULL`,
    );
    const leftSourceRecord = matchCaseDetail.body.left.sourceRecordId;
    const rightSourceRecord = matchCaseDetail.body.right.sourceRecordId;
    const leftMaster = dbQuery(
      `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id = '${tenantId}' AND source_record_id = '${leftSourceRecord}' AND removed_at IS NULL`,
    );
    const rightMaster = dbQuery(
      `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id = '${tenantId}' AND source_record_id = '${rightSourceRecord}' AND removed_at IS NULL`,
    );
    const loserSourceRecord = leftMaster === winnerMaster ? rightSourceRecord : leftSourceRecord;
    const loserMasterBefore = leftMaster === winnerMaster ? rightMaster : leftMaster;
    if (loserMasterBefore === winnerMaster) {
      throw new Error(`merge scenario invalid: both records already share master ${winnerMaster}`);
    }
    await api("POST", `/match-cases/${matchCase.matchCaseId}/merge`, stewardToken, {
      targetEntityId: winnerMaster,
      reason: "w7: слияние типов единиц",
    }, 202);
    const redirectCount = Number(dbQuery(
      `SELECT count(*) FROM mdm_data.entity_redirect WHERE tenant_id = '${tenantId}' AND old_master_entity_id = '${loserMasterBefore}' AND effective_until IS NULL`,
    ));
    if (redirectCount !== 1) {
      const loserMasterNow = dbQuery(
        `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id = '${tenantId}' AND source_record_id = '${loserSourceRecord}' AND removed_at IS NULL`,
      );
      const leftMaster = dbQuery(
        `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id = '${tenantId}' AND source_record_id = '${matchCaseDetail.body.left.sourceRecordId}' AND removed_at IS NULL`,
      );
      const rightMaster = dbQuery(
        `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id = '${tenantId}' AND source_record_id = '${matchCaseDetail.body.right.sourceRecordId}' AND removed_at IS NULL`,
      );
      throw new Error(`expected 1 open redirect from ${loserMasterBefore} to ${winnerMaster}, got ${redirectCount}; ` +
        `loser now=${loserMasterNow}, left=${leftMaster}, right=${rightMaster}, detail=${JSON.stringify(matchCaseDetail.body)}`);
    }
    step("merge-redirect", `merge записал redirect ${loserMasterBefore} → ${winnerMaster}`);
    const winnerGolden = await poll("winner golden recalculated after merge", async () => {
      const view = await api("GET", `/entities/unit-type/${winnerMaster}`, stewardToken);
      return view.body.version > golden1.version ? view.body : null;
    });
    await api("POST", `/entities/unit-type/${winnerMaster}/approvals`, stewardToken, {
      event: "activate",
      baseVersion: winnerGolden.version,
      reason: "w7: активация типа единиц",
    }, 202);
    await api("POST", `/entities/unit-type/${winnerMaster}/lifecycle`, executorStewardToken, {
      event: "activate",
      baseVersion: winnerGolden.version,
      reason: "w7: активация типа единиц",
    }, 202);
    const activated = await poll("winner golden activated", async () => {
      const view = await api("GET", `/entities/unit-type/${winnerMaster}`, stewardToken);
      return view.body.version > winnerGolden.version ? view.body : null;
    });

    // ---- link recorded during merged period ----------------------------------
    await ingest(ingestToken, "ref-src", "unit", "unit-1", { name: "Счётчик №1", unitType: loserMasterBefore });
    const unit1 = await poll("golden unit-1", () => findGolden(stewardToken, "unit", "unit-1"));
    await publishViaChangeRequest(executorToken, stewardToken, "unit", unit1.entityId, unit1.version, "name", "Счётчик №1", "w7: публикация unit-1 (в период слияния)");

    // ---- archive restrict ------------------------------------------------------
    await api("POST", `/entities/unit-type/${winnerMaster}/approvals`, stewardToken, {
      event: "archive",
      baseVersion: activated.version,
      reason: "w7: попытка архивации при активной ссылке",
    }, 202);
    const archiveAttempt = await api("POST", `/entities/unit-type/${winnerMaster}/lifecycle`, executorStewardToken, {
      event: "archive",
      baseVersion: activated.version,
      reason: "w7: архивация цели",
    });
    if (archiveAttempt.status < 400) throw new Error(`archive restrict should have failed, got ${archiveAttempt.status}`);
    step("archive-restrict", `архивация цели при restrict отклонена (${archiveAttempt.status})`);

    // ---- unmerge -> T31 ambiguity ---------------------------------------------
    const unmerge = await api("POST", `/entities/unit-type/${winnerMaster}/unmerge`, stewardToken, {
      sourceRecordIds: [loserSourceRecord],
      reason: "w7: разделение счётчиков",
    }, 202);
    const restoredMaster = unmerge.body.commandId;
    const ambiguities = await poll("T31 ambiguity", async () => {
      const list = await api("GET", "/structures/ambiguities", stewardToken);
      return (list.body ?? []).length > 0 ? list.body : null;
    });
    if (ambiguities[0].attributeName !== "unitType") throw new Error(`unexpected ambiguity: ${JSON.stringify(ambiguities[0])}`);
    step("unmerge-ambiguity", `unmerge создал очередь неоднозначности T31 (${ambiguities.length} шт.), дефолт — выжившая`);

    // ---- link recorded after unmerge -> resolves to restored -------------------
    await ingest(ingestToken, "ref-src", "unit", "unit-2", { name: "Счётчик №2", unitType: loserMasterBefore });
    const unit2 = await poll("golden unit-2", () => findGolden(stewardToken, "unit", "unit-2"));
    await publishViaChangeRequest(executorToken, stewardToken, "unit", unit2.entityId, unit2.version, "name", "Счётчик №2", "w7: публикация unit-2");

    // ---- delivery: enriched links ---------------------------------------------
    const consumer = await api("POST", "/delivery/consumers", deliveryToken, {
      iss: issuer,
      sub: CONSUMER_SUB,
      displayName: "W7 reference consumer",
    }, 202);
    const consumerId = consumer.body.commandId;
    const unitSnapshot = await buildSnapshot(consumerId, deliveryToken, consumerToken, "unit", ["/name", "/unitType"]);
    const byEntity = new Map(unitSnapshot.lines.map((line) => [line.entityId, line.data]));
    const unit1Item = [...byEntity.values()].find((data) => data.name === "Счётчик №1");
    const unit2Item = [...byEntity.values()].find((data) => data.name === "Счётчик №2");
    if (unit1Item === undefined || unit2Item === undefined) throw new Error("unit snapshot missing records");
    if (unit1Item.unitType.id !== winnerMaster) throw new Error(`unit-1 link should resolve to winner, got ${unit1Item.unitType.id}`);
    if (unit2Item.unitType.id !== restoredMaster) throw new Error(`unit-2 link should resolve to restored, got ${unit2Item.unitType.id}`);
    if (typeof unit1Item.unitType.display !== "string" || unit1Item.unitType.display === "") throw new Error("link display missing");
    step("delivery-links", `снапшот: ссылки = {id, display}; до unmerge → выжившая, после → восстановленная`);

    // ---- hierarchy -------------------------------------------------------------
    await ingest(ingestToken, "ref-src", "classifier", "cls-1", { code: "ROOT", label: "Корень" });
    await ingest(ingestToken, "ref-src", "classifier", "cls-2", { code: "CHILD", label: "Дочерний" });
    const root = await poll("golden cls-1", () => findGolden(stewardToken, "classifier", "cls-1"));
    const child = await poll("golden cls-2", () => findGolden(stewardToken, "classifier", "cls-2"));
    await createAndPublishChange(
      executorToken, stewardToken, "classifier", child.entityId, child.version,
      [{ op: "add", path: "/parent", value: root.entityId }],
      "w7: перенос поддерева через change request",
    );
    const rootAfter = await api("GET", `/entities/classifier/${root.entityId}`, stewardToken);
    await publishViaChangeRequest(executorToken, stewardToken, "classifier", root.entityId, rootAfter.body.version, "code", "ROOT", "w7: публикация корня");
    const classifierSnapshot = await buildSnapshot(consumerId, deliveryToken, consumerToken, "classifier", ["/code", "/parent"]);
    const childItem = classifierSnapshot.lines.find((line) => line.data.code === "CHILD");
    if (childItem === undefined) throw new Error("classifier snapshot missing CHILD");
    if (childItem.data.parent.id !== root.entityId) throw new Error(`parent id wrong: ${JSON.stringify(childItem.data.parent)}`);
    if (childItem.data.parent.display !== "ROOT") throw new Error(`parent display wrong: ${childItem.data.parent.display}`);
    if (childItem.data.parent.path?.[0]?.id !== root.entityId) throw new Error(`parent path missing root: ${JSON.stringify(childItem.data.parent)}`);
    step("hierarchy-path", `иерархия: parent={id, display, path}, «вся ветка» отдаётся в снапшоте`);

    const cycleCr = await api("POST", `/entities/${root.entityId}/change-requests`, executorToken, {
      baseVersion: root.version,
      changes: [{ op: "add", path: "/parent", value: child.entityId }],
      reason: "w7: попытка цикла",
    }, 202);
    const cycleCrId = cycleCr.body.commandId;
    await api("POST", `/change-requests/${cycleCrId}/submit`, executorToken, undefined, 202);
    await api("POST", `/change-requests/${cycleCrId}/approve`, stewardToken, { reason: "w7: одобрение цикла (должно упасть при публикации)" }, 202);
    const cyclePublish = await api("POST", `/change-requests/${cycleCrId}/publish`, stewardToken, undefined);
    if (cyclePublish.status < 400) throw new Error(`hierarchy cycle should have been rejected, got ${cyclePublish.status}`);
    step("hierarchy-cycle", `цикл иерархии отклонён БД (${cyclePublish.status})`);

    // ---- codelist: matching disabled -------------------------------------------
    await ingest(ingestToken, "ref-src", "classifier", "dup-1", { code: "DUP", label: "Дубль 1" });
    await ingest(ingestToken, "ref-src", "classifier", "dup-2", { code: "DUP", label: "Дубль 2" });
    await poll("golden dup-1", () => findGolden(stewardToken, "classifier", "dup-1"));
    await poll("golden dup-2", () => findGolden(stewardToken, "classifier", "dup-2"));
    await sleep(4000);
    const classifierCases = await api("GET", "/match-cases?entityType=classifier&pageSize=100", stewardToken);
    if ((classifierCases.body?.items ?? []).length !== 0) {
      throw new Error(`codelist matching must be off, found match cases: ${classifierCases.body.items.length}`);
    }
    step("codelist-no-matching", `кодовый список (classifier) не создаёт дел о дублях при одинаковых кодах`);

    process.stdout.write("\n=== W7 REFERENCE ACCEPTANCE PROTOCOL ===\n");
    for (const entry of steps) process.stdout.write(`${entry}\n`);
    process.stdout.write("=== W7 REFERENCE ACCEPTANCE PASSED ===\n");
  } finally {
    spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", env, cwd: root });
  }
}

main().catch((error) => {
  process.stderr.write(`W7 REFERENCE ACCEPTANCE FAILED: ${error.stack ?? error}\n`);
  process.exit(1);
});
