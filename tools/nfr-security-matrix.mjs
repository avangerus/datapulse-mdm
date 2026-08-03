// P2-I5 (macro outcome C, security half) — the live attack matrix.
//
// Every entry is a REAL request against the running certification stack (or a real connection as a
// least-privilege database role), not an assertion about source code. Three disciplines make the
// result mean something:
//
//   * ZERO SIDE EFFECTS. A full database inventory is taken before and after the battery; every
//     negative must leave it byte-identical. A denial that still wrote something is a finding.
//   * DISTINGUISHING CONTROL. The battery ends with a deliberate, authorised positive that MUST
//     move the same inventory. Without it, "nothing changed" would be equally consistent with a
//     harness that never reached the server at all.
//   * NO EMPTY MATRIX. A skipped or unreachable probe is a FAILURE, never a silent pass; the run
//     asserts that it actually executed every declared entry.
//
// Usage: node tools/nfr-security-matrix.mjs
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { API_BASE, PROJECT, WEB_PORT } from "./nfr/profile.mjs";
import {
  CERT_CLIENTS, IDENTITIES, api, clientToken, compose, loadEnv, passwordToken, psql, psqlValue,
  scrapeMetrics, serviceContainerName,
} from "./nfr/stack.mjs";
import { checksumOf } from "./nfr/fixture-model.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const env = loadEnv();
const entries = [];
const findings = [];

function record(id, area, expectation, passed, observed) {
  entries.push({ id, area, expectation, passed, observed });
  process.stdout.write(`  ${passed ? "[OK]  " : "[FAIL]"} ${id.padEnd(28)} ${expectation} — ${observed}\n`);
  if (!passed) findings.push({ severity: "high", id, area, detail: `${expectation}; наблюдалось: ${observed}` });
}

// A denial must not leak whether the object exists: the body shape for a real-but-foreign id and
// for a random id has to be indistinguishable.
function bodyShape(response) {
  if (!response.body || typeof response.body !== "object") return `status=${response.status}|nobody`;
  const keys = Object.keys(response.body).filter((k) => k !== "requestId" && k !== "instance" && k !== "detail" && k !== "title").sort();
  return `status=${response.status}|keys=${keys.join(",")}`;
}

function inventory() {
  const one = (sql) => Number(psqlValue(sql, { env }) || 0);
  return {
    sourceRecordVersions: one("SELECT count(*) FROM mdm_data.source_record_version"),
    sourceRecords: one("SELECT count(*) FROM mdm_data.source_record"),
    ingestionBatches: one("SELECT count(*) FROM mdm_data.ingestion_batch"),
    rejections: one("SELECT count(*) FROM mdm_data.source_record_rejection"),
    masterEntities: one("SELECT count(*) FROM mdm_data.master_entity"),
    goldenVersions: one("SELECT count(*) FROM mdm_data.golden_record_version"),
    changeRequests: one("SELECT count(*) FROM mdm_data.change_request"),
    manualOverrides: one("SELECT count(*) FROM mdm_data.manual_override"),
    lifecycleApprovals: one("SELECT count(*) FROM mdm_data.lifecycle_approval"),
    commandReceipts: one("SELECT count(*) FROM mdm_delivery.command_receipt"),
    deliveryConsumers: one("SELECT count(*) FROM mdm_delivery.delivery_consumer"),
    deliverySubscriptions: one("SELECT count(*) FROM mdm_delivery.delivery_subscription"),
    deliverySnapshots: one("SELECT count(*) FROM mdm_delivery.delivery_snapshot"),
    deliveryAcks: one("SELECT count(*) FROM mdm_delivery.delivery_ack"),
    roleBindings: one("SELECT count(*) FROM mdm_security.actor_role_binding"),
    auditEvents: one("SELECT count(*) FROM mdm_audit.audit_event"),
    outboxEvents: one("SELECT count(*) FROM mdm_delivery.outbox_event"),
  };
}

function diff(before, after) {
  const changed = {};
  for (const key of Object.keys(before)) if (before[key] !== after[key]) changed[key] = { before: before[key], after: after[key] };
  return changed;
}

// A token signed by an issuer the resource server has never heard of, carrying otherwise perfect
// claims. This is the cross-issuer case: same shape, same scopes, same tenant — different trust root.
function mintForeignToken(claims) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT", kid: "foreign" });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({ iss: "http://evil.invalid/realms/datapulse", sub: randomUUID(), aud: "datapulse", iat: now, exp: now + 3600, ...claims });
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
}

// Connects over the SERVICE HOSTNAME, not loopback. The official image's pg_hba trusts
// 127.0.0.1/32 unconditionally, so a loopback connection proves nothing about credentials; the
// application reaches the database by service name, where scram-sha-256 actually applies.
const DB_HOST = "database";

function dbAs(role, sql, { credentialVar = null } = {}) {
  const credentialVars = new Map([
    ["app_worker", "APP_WORKER_DB_PASSWORD"],
    ["app_admin", "APP_ADMIN_DB_PASSWORD"],
  ]);
  const variable = credentialVar ?? credentialVars.get(role) ?? "APP_DB_PASSWORD";
  const r = compose(env, ["exec", "-T", "-e", `PGPASSWORD=${env[variable]}`,
    "database", "psql", "-tAX", "-h", DB_HOST, "-U", role, "-d", "datapulse", "-c", sql], { capture: true });
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

// The projected fields a delivery subscription is entitled to, derived from the model that is
// actually published for the entity type rather than hard-coded.
export function deliveryAllowlist(entityType, { limit = 3, env: e = env } = {}) {
  const raw = psqlValue(
    `SELECT string_agg(a.value->>'name', ',') FROM mdm_control.model_version mv,
       LATERAL jsonb_array_elements(mv.definition->'attributes') a
      WHERE mv.status='published' AND mv.definition->>'entityType'='${entityType}'`,
    { env: e },
  );
  const names = raw.split(",").filter(Boolean).slice(0, limit);
  return names.map((n) => `/${n}`);
}

// Register-or-reuse the consumer and subscription the consumer-isolation probes attack. Uses only
// public admin/consume endpoints; runs before the battery's inventory snapshot.
async function ensureSubscription(tokens, entityType) {
  const claims = JSON.parse(Buffer.from(tokens.consumerA.split(".")[1], "base64url").toString("utf8"));
  const list = await api("GET", "/delivery/consumers", tokens.admin);
  let consumerId = (list.body ?? []).find((c) => c.iss === claims.iss && c.sub === claims.sub)?.consumerId;
  if (!consumerId) {
    const created = await api("POST", "/delivery/consumers", tokens.admin, {
      body: { iss: claims.iss, sub: claims.sub, azp: claims.azp, displayName: "P2-I5 certification consumer A" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (created.status !== 202) return null;
    consumerId = created.body.commandId;
  }
  const mine = await api("GET", "/delivery/subscriptions", tokens.consumerA);
  const existing = (mine.body ?? []).find((s) => s.entityType === entityType && s.active !== false);
  if (existing) return existing.subscriptionId;
  // fieldAllowlist is mandatory by contract: a subscription must state exactly which projected
  // fields the consumer is entitled to, so there is no "everything" subscription to attack.
  const allowlist = deliveryAllowlist(entityType);
  const created = await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, tokens.admin, {
    body: { entityType, targetFreshnessSeconds: 3600, fieldAllowlist: allowlist },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  return created.status === 202 ? created.body.commandId : null;
}

async function main() {
  process.stdout.write("[security] P2-I5 live attack matrix\n");

  const tokens = {
    ingest: await passwordToken("ingest-user", "INGEST_USER_PASSWORD", env),
    reviewer: await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env),
    executor: await passwordToken("executor-user", "EXECUTOR_USER_PASSWORD", env),
    tenant2: await passwordToken("tenant2-user", "TENANT2_USER_PASSWORD", env),
    // The platform-operator contour (mdm:configure) — the authority the pipeline quarantine
    // inventory and redrive sit behind.
    operator: await passwordToken("integration-user", "INTEGRATION_USER_PASSWORD", env),
    admin: await clientToken(IDENTITIES.deliveryAdminClientId, "DELIVERY_ADMIN_CLIENT_SECRET", env),
    consumerA: await clientToken(IDENTITIES.consumerAClientId, "CONSUMER_A_CLIENT_SECRET", env),
    consumerB: await clientToken(IDENTITIES.consumerBClientId, "CONSUMER_B_CLIENT_SECRET", env),
    consumerT2: await clientToken(IDENTITIES.consumerT2ClientId, "CONSUMER_T2_CLIENT_SECRET", env),
    noTenant: await clientToken(CERT_CLIENTS.noTenantClientId, "NFR_NOTENANT_CLIENT_TOKEN", env),
    noScope: await clientToken(CERT_CLIENTS.noScopeClientId, "NFR_NOSCOPE_CLIENT_TOKEN", env),
    readOnly: await clientToken(CERT_CLIENTS.readOnlyClientId, "NFR_READONLY_CLIENT_TOKEN", env),
  };

  const targetType = psqlValue("SELECT entity_type FROM mdm_data.master_entity GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", { env });
  if (!targetType) throw new Error("в базе нет мастер-записей — сначала соберите корпус");
  const realEntityId = psqlValue(`SELECT id FROM mdm_data.master_entity WHERE entity_type='${targetType}' LIMIT 1`, { env });
  const randomEntityId = randomUUID();

  // Consumer-isolation probes need a real subscription to attack. Registering it BEFORE the
  // inventory snapshot keeps the zero-side-effect assertion honest: setup is not a side effect of
  // an attack, and a probe that cannot run must never be reported as a pass.
  const subscriptionId = await ensureSubscription(tokens, targetType);

  const before = inventory();

  // --- A. Authentication -----------------------------------------------------------------------
  let r = await api("GET", `/entities/${targetType}?pageSize=1`, null);
  record("auth.anonymous", "authn", "аноним получает 401", r.status === 401, `status=${r.status}`);

  r = await api("GET", `/entities/${targetType}?pageSize=1`, "not-a-jwt");
  record("auth.malformed", "authn", "мусорный токен получает 401", r.status === 401, `status=${r.status}`);

  const tampered = `${tokens.reviewer.split(".").slice(0, 2).join(".")}.${Buffer.from("forged").toString("base64url")}`;
  r = await api("GET", `/entities/${targetType}?pageSize=1`, tampered);
  record("auth.tampered-signature", "authn", "подменённая подпись получает 401", r.status === 401, `status=${r.status}`);

  const foreign = mintForeignToken({ scope: "mdm:read mdm:steward", tenant_id: IDENTITIES.tenant1 });
  r = await api("GET", `/entities/${targetType}?pageSize=1`, foreign);
  record("auth.cross-issuer", "authn", "валидно подписанный токен ЧУЖОГО issuer получает 401", r.status === 401, `status=${r.status}`);

  // --- B. Authorization ------------------------------------------------------------------------
  r = await api("GET", `/entities/${targetType}?pageSize=1`, tokens.noTenant);
  record("authz.no-tenant-claim", "authz", "валидный scope без tenant-claim получает 403", r.status === 403, `status=${r.status}`);

  r = await api("GET", `/entities/${targetType}?pageSize=1`, tokens.noScope);
  record("authz.no-scope", "authz", "валидный tenant без product-scope получает 403", r.status === 403, `status=${r.status}`);

  r = await api("GET", "/delivery/consumers", tokens.consumerA);
  record("authz.consumer-to-admin", "authz", "mdm:consume не пускает в delivery-admin", r.status === 403, `status=${r.status}`);

  r = await api("GET", "/delivery/subscriptions", tokens.admin);
  record("authz.admin-to-consume", "authz", "mdm:delivery-admin не пускает в consume-контур", r.status === 403, `status=${r.status}`);

  // Read authority is genuinely granted, stewardship authority genuinely is not — the pair is what
  // makes this a scope-separation result rather than a blanket denial.
  const readerCanRead = await api("GET", `/entities/${targetType}?pageSize=1`, tokens.readOnly);
  r = await api("POST", `/entities/${targetType}/${realEntityId}/overrides`, tokens.readOnly, {
    body: { attributePath: "/legalName", value: "x", reason: "неавторизованная попытка", validUntil: new Date(Date.now() + 60_000).toISOString() },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  record("authz.reader-cannot-steward", "authz", "идентичность только с mdm:read читает, но не выполняет stewardship-команду",
    readerCanRead.status === 200 && r.status === 403, `чтение=${readerCanRead.status} команда=${r.status}`);

  // Redrive is the one lever that returns abandoned work to the pipeline, so the separation between
  // daily stewardship and administrative operation of the platform is asserted in BOTH directions:
  // the steward is refused, and the operator is genuinely admitted. A blanket denial would prove
  // nothing about scope separation.
  const stewardQuarantine = await api("GET", "/pipeline/quarantine?limit=1", tokens.reviewer);
  const operatorQuarantine = await api("GET", "/pipeline/quarantine?limit=1", tokens.operator);
  record("authz.pipeline-quarantine-requires-configure", "authz",
    "инвентарь карантина конвейера доступен mdm:configure и закрыт для stewardship-scope",
    stewardQuarantine.status === 403 && operatorQuarantine.status === 200,
    `steward=${stewardQuarantine.status} operator=${operatorQuarantine.status}`);

  // Zero side effects on denial is asserted on the append-only tables themselves, not inferred from
  // the status code: a 403 that still wrote a row would be a worse defect than a 200.
  const someEvent = psqlValue("SELECT event_id FROM mdm_delivery.outbox_event LIMIT 1", { env });
  const redriveCountsSql = "SELECT (SELECT count(*) FROM mdm_delivery.delivery_redrive)||'|'"
    + "||(SELECT count(*) FROM mdm_delivery.delivery_attempt)||'|'"
    + "||(SELECT count(*) FROM mdm_audit.audit_event)";
  const beforeRedrive = psqlValue(redriveCountsSql, { env });
  const deniedRedrive = await api("POST", `/pipeline/quarantine/${someEvent}/redrive`, tokens.reviewer, {
    body: { consumer: "matching", reason: "неавторизованная попытка redrive" },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  const afterRedrive = psqlValue(redriveCountsSql, { env });
  record("authz.pipeline-redrive-requires-configure", "authz",
    "stewardship-scope не выполняет redrive и не оставляет никаких следов",
    deniedRedrive.status === 403 && beforeRedrive === afterRedrive,
    `status=${deniedRedrive.status} redrives|attempts|audit: ${beforeRedrive} -> ${afterRedrive}`);

  // --- C. Tenant isolation ---------------------------------------------------------------------
  const foreignRead = await api("GET", `/entities/${targetType}/${realEntityId}`, tokens.tenant2);
  const randomRead = await api("GET", `/entities/${targetType}/${randomEntityId}`, tokens.tenant2);
  record("tenant.cross-read", "tenant", "чужой тенант не читает запись другого тенанта",
    foreignRead.status === 404 || foreignRead.status === 403, `status=${foreignRead.status}`);
  record("tenant.no-existence-leak", "tenant", "ответ по чужому реальному id неотличим от случайного",
    bodyShape(foreignRead) === bodyShape(randomRead), `${bodyShape(foreignRead)} vs ${bodyShape(randomRead)}`);

  const foreignList = await api("GET", `/entities/${targetType}?pageSize=50`, tokens.tenant2);
  record("tenant.cross-list", "tenant", "список чужого тенанта пуст, а не запрещён и не полон",
    foreignList.status === 200 && (foreignList.body?.items ?? []).length === 0, `status=${foreignList.status} items=${(foreignList.body?.items ?? []).length}`);

  const rlsCross = dbAs("app_runtime", `SET datapulse.tenant_id='${IDENTITIES.tenant2}'; SET datapulse.actor_id='probe'; SELECT count(*) FROM mdm_data.master_entity;`);
  record("tenant.rls-cross", "tenant", "RLS не отдаёт строки тенанта 1 под контекстом тенанта 2",
    rlsCross.status === 0 && rlsCross.out.split("\n").pop() === "0", `out=${rlsCross.out.split("\n").pop()} err=${rlsCross.err.slice(0, 80)}`);

  const rlsNoContext = dbAs("app_runtime", "SELECT count(*) FROM mdm_data.master_entity;");
  record("tenant.rls-fail-closed", "tenant", "без tenant-контекста запрос падает, а не отдаёт всё",
    rlsNoContext.status !== 0, `status=${rlsNoContext.status} err=${rlsNoContext.err.slice(0, 90)}`);

  // --- D. Consumer isolation -------------------------------------------------------------------
  if (subscriptionId) {
    r = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, tokens.consumerB, {
      body: {}, idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record("consumer.cross-consumer", "consumer", "consumer B не строит снапшот по подписке consumer A",
      r.status === 403 || r.status === 404, `status=${r.status}`);
    r = await api("GET", `/delivery/subscriptions/${subscriptionId}/snapshots/current`, tokens.consumerT2);
    record("consumer.cross-tenant-consumer", "consumer", "consumer тенанта 2 с ТЕМ ЖЕ scope не читает подписку тенанта 1",
      r.status === 403 || r.status === 404, `status=${r.status}`);
  } else {
    record("consumer.cross-consumer", "consumer", "нужна зарегистрированная подписка", false, "подписку зарегистрировать не удалось — проба не выполнена");
    record("consumer.cross-tenant-consumer", "consumer", "нужна зарегистрированная подписка", false, "подписку зарегистрировать не удалось — проба не выполнена");
  }

  // --- E. Authority before idempotency ---------------------------------------------------------
  const sharedKey = randomUUID();
  const payload = { legalName: "Атакующий", registryCode: "ATTACK-0001", region: "Москва" };
  const denied = await api("POST", "/source-records", tokens.noScope, {
    body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `attack-${sharedKey}`, schemaVersion: 1, payload, checksum: checksumOf(payload) },
    idempotencyKey: sharedKey, correlationId: randomUUID(),
  });
  const receiptAfterDenial = Number(psqlValue(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE idempotency_key='${sharedKey}'`, { env }));
  record("idempotency.authority-first", "authz", "отказ по авторизации не оставляет идемпотентной расписки",
    denied.status === 403 && receiptAfterDenial === 0, `status=${denied.status} receipts=${receiptAfterDenial}`);

  // --- F. Least-privilege database roles -------------------------------------------------------
  const runtimeWorkerFn = dbAs("app_runtime", `SET datapulse.tenant_id='${IDENTITIES.tenant1}'; SET datapulse.actor_id='probe'; SELECT mdm_api.claim_pipeline_events('matching', ARRAY['source-record.received.v1'], 1);`);
  record("dbrole.runtime-cannot-claim", "dbrole", "app_runtime не исполняет worker-функцию",
    runtimeWorkerFn.status !== 0 && /permission denied/i.test(runtimeWorkerFn.err), `err=${runtimeWorkerFn.err.split("\n")[0]?.slice(0, 90)}`);

  // Real column names on purpose: a denial produced by a typo would prove nothing about privileges.
  const runtimeRoleWrite = dbAs("app_runtime", `SET datapulse.tenant_id='${IDENTITIES.tenant1}'; SET datapulse.actor_id='probe'; INSERT INTO mdm_security.actor_role_binding(tenant_id, actor_id, role, granted_by) VALUES ('${IDENTITIES.tenant1}','attacker','data_steward','probe');`);
  record("dbrole.runtime-cannot-bind-role", "dbrole", "app_runtime не пишет привязки ролей",
    runtimeRoleWrite.status !== 0 && /permission denied/i.test(runtimeRoleWrite.err),
    `err=${runtimeRoleWrite.err.split("\n").find((l) => l.includes("ERROR"))?.slice(0, 90) ?? runtimeRoleWrite.err.slice(0, 90)}`);

  const workerRuntimeFn = dbAs("app_worker", `SET datapulse.tenant_id='${IDENTITIES.tenant1}'; SET datapulse.actor_id='probe'; SELECT mdm_api.grant_actor_role('${IDENTITIES.tenant1}'::uuid,'probe',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'x','data_steward','probe');`);
  record("dbrole.worker-cannot-grant", "dbrole", "app_worker не выдаёт роли",
    workerRuntimeFn.status !== 0 && /permission denied/i.test(workerRuntimeFn.err), `err=${workerRuntimeFn.err.split("\n")[0]?.slice(0, 90)}`);

  // Both directions, otherwise "the worker can log in with its own password" would stay green even
  // if every role shared one password. The cross attempt uses app_runtime's credential explicitly.
  const ownAuth = dbAs("app_worker", "SELECT 1;");
  const crossAuth = dbAs("app_worker", "SELECT 1;", { credentialVar: "APP_DB_PASSWORD" });
  record("dbrole.distinct-secrets", "dbrole", "app_worker входит своим секретом и НЕ входит секретом app_runtime",
    ownAuth.status === 0 && crossAuth.status !== 0,
    `свой=${ownAuth.status} чужой=${crossAuth.status} ${crossAuth.err.split("\n").find((l) => l.includes("FATAL"))?.slice(0, 70) ?? ""}`);

  // --- G. Input, parser and resource limits ----------------------------------------------------
  const tooMany = Array.from({ length: 501 }, (_, i) => {
    const p = { legalName: `x${i}`, registryCode: `LIM-${i}`, region: "Москва" };
    return { sourceEntityType: targetType, externalId: `limit-${i}`, schemaVersion: 1, payload: p, checksum: checksumOf(p) };
  });
  r = await api("POST", "/ingestion-batches/load", tokens.ingest, {
    body: { sourceSystem: "crm", records: tooMany, rejections: [], reason: "проба лимита размера партии" },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  record("limits.batch-size", "limits", "партия свыше объявленного лимита отклоняется", r.status >= 400 && r.status < 500, `status=${r.status}`);

  const bigNumberPayload = { legalName: "Число", registryCode: "NUM-0001", region: "9".repeat(1001) };
  r = await api("POST", "/source-records", tokens.ingest, {
    body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `num-${randomUUID()}`, schemaVersion: 1, payload: { ...bigNumberPayload, amount: Number(`1e400`) || 0 }, checksum: "0".repeat(64) },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  record("limits.forged-checksum", "limits", "подделанная checksum отклоняется", r.status >= 400 && r.status < 500, `status=${r.status}`);

  // Built as TEXT, not as a nested object: computing a canonical checksum over 1500 levels would
  // blow this process's own stack before the server ever saw the request. The parser is expected to
  // reject the document during parsing, long before any checksum is compared, so a dummy checksum
  // is the correct payload here.
  const depth = 1500;
  const deepBody = `{"sourceSystem":"crm","sourceEntityType":"${targetType}","externalId":"deep-${randomUUID()}","schemaVersion":1,"checksum":"${"0".repeat(64)}","payload":${"{\"v\":".repeat(depth)}1${"}".repeat(depth)}}`;
  const deepResponse = await fetch(`${API_BASE}/source-records`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      Authorization: `Bearer ${tokens.ingest}`, "Idempotency-Key": randomUUID(), "X-Correlation-Id": randomUUID(),
    },
    body: deepBody,
  }).catch(() => ({ status: 0 }));
  record("limits.deep-nesting", "limits", "глубоко вложенный JSON отклоняется, а не роняет сервис",
    deepResponse.status >= 400 && deepResponse.status < 500, `глубина ${depth}, status=${deepResponse.status}`);

  const hugePayload = { legalName: "A".repeat(8 * 1024 * 1024), registryCode: "HUGE-0001", region: "Москва" };
  r = await api("POST", "/source-records", tokens.ingest, {
    body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `huge-${randomUUID()}`, schemaVersion: 1, payload: hugePayload, checksum: checksumOf(hugePayload) },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  }).catch(() => ({ status: 0 }));
  record("limits.huge-body", "limits", "8 МБ тело не принимается молча", r.status >= 400, `status=${r.status}`);

  const healthAfterAbuse = await api("GET", `/entities/${targetType}?pageSize=1`, tokens.reviewer);
  record("limits.service-survives", "limits", "после серии злоупотреблений сервис жив", healthAfterAbuse.status === 200, `status=${healthAfterAbuse.status}`);

  // --- H. Exposure -----------------------------------------------------------------------------
  const edgeActuator = await fetch(`http://localhost:${WEB_PORT}/actuator/prometheus`).then(async (res) => ({ status: res.status, text: await res.text() })).catch(() => ({ status: 0, text: "" }));
  record("exposure.actuator-not-proxied", "exposure", "management-контур не отдаётся через edge",
    !/^#\s*HELP/m.test(edgeActuator.text), `status=${edgeActuator.status} prometheus-формат=${/^#\s*HELP/m.test(edgeActuator.text)}`);

  const metrics = scrapeMetrics({ env });
  const metricKeys = [...metrics.keys()].join("\n");
  const tenantInMetrics = metricKeys.includes(IDENTITIES.tenant1) || metricKeys.includes(IDENTITIES.tenant2);
  const credentialValues = ["APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "KEYCLOAK_DB_PASSWORD", "CONSUMER_A_CLIENT_SECRET", "DELIVERY_ADMIN_CLIENT_SECRET"].map((k) => env[k]).filter(Boolean);
  const credentialInMetrics = credentialValues.some((v) => metricKeys.includes(v));
  record("exposure.metrics-no-tenant", "exposure", "в метках метрик нет tenant-идентификаторов", !tenantInMetrics, `series=${metrics.size}`);
  record("exposure.metrics-no-secret", "exposure", "в метках метрик нет секретов", !credentialInMetrics, `проверено ${credentialValues.length} значений`);

  const logs = spawnSync("docker", ["logs", "--tail", "4000", serviceContainerName("application")], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const logText = `${logs.stdout ?? ""}${logs.stderr ?? ""}`;
  const credentialInLogs = credentialValues.filter((v) => logText.includes(v));
  record("exposure.logs-no-secret", "exposure", "в логах приложения нет значений секретов", credentialInLogs.length === 0, `просмотрено ${logText.length} символов`);

  const problem = await api("GET", `/entities/${targetType}/${randomEntityId}`, tokens.reviewer);
  const leaksInternals = /at [a-z.]+\(|Exception|SQLSTATE|org\.springframework/i.test(problem.text);
  record("exposure.no-stacktrace", "exposure", "problem-ответ не раскрывает внутренности", !leaksInternals, `status=${problem.status} len=${problem.text.length}`);

  // --- Zero side effects + distinguishing control ----------------------------------------------
  const after = inventory();
  const changed = diff(before, after);
  // The corpus pipeline may still be settling in the background; only tables a NEGATIVE could have
  // written are load-bearing here, and they must be untouched.
  // The guarded set now also covers delivery snapshots — the table the cross-consumer build attempt
  // targets. Leaving it out was blind exactly where a side effect was most likely; snapshots are
  // only ever created by a consumer request, so guarding them is deterministic.
  //
  // Command receipts stay OUT of this aggregate on purpose: the background worker legitimately
  // writes them on its own schedule (override expiry, retention sweeps), so a global delta would be
  // flaky rather than meaningful. The authority-before-idempotency probe already asserts the exact
  // thing that matters — that the DENIED command's own key left no receipt.
  const guarded = ["sourceRecords", "sourceRecordVersions", "ingestionBatches", "rejections", "changeRequests",
    "manualOverrides", "lifecycleApprovals", "deliveryConsumers", "deliverySubscriptions", "deliverySnapshots",
    "deliveryAcks", "roleBindings"];
  const guardedChanges = Object.fromEntries(Object.entries(changed).filter(([k]) => guarded.includes(k)));
  record("effects.zero-side-effects", "effects", "ни одна отрицательная проба ничего не записала",
    Object.keys(guardedChanges).length === 0, JSON.stringify(guardedChanges));

  const controlPayload = { legalName: "Контрольная запись", registryCode: `CTRL-${randomUUID().slice(0, 8)}`, region: "Москва" };
  const control = await api("POST", "/source-records", tokens.ingest, {
    body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `control-${randomUUID()}`, schemaVersion: 1, payload: controlPayload, checksum: checksumOf(controlPayload) },
    idempotencyKey: randomUUID(), correlationId: randomUUID(),
  });
  const afterControl = inventory();
  record("effects.control-does-change", "effects", "разрешённая операция ДЕЙСТВИТЕЛЬНО двигает тот же инвентарь",
    control.status === 202 && afterControl.sourceRecordVersions > after.sourceRecordVersions,
    `status=${control.status} версий ${after.sourceRecordVersions} -> ${afterControl.sourceRecordVersions}`);

  const executed = entries.length;
  const passed = entries.every((e) => e.passed);
  const evidence = {
    verdict: passed ? "PASS" : "FAIL",
    project: PROJECT, apiBase: API_BASE,
    target: { entityType: targetType, entityId: realEntityId },
    entries, findings,
    inventory: { before, after, afterControl, changedDuringBattery: changed },
  };
  const path = writeEvidence("security-matrix", evidence);
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`SECURITY MATRIX: ${passed ? "PASS" : "FAIL"} — ${entries.filter((e) => e.passed).length}/${executed} проб, findings ${findings.length}\n`);
  process.exitCode = passed ? 0 : 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[security] ERROR: ${error.message}\n${error.stack}\n`);
  process.exitCode = 1;
}
