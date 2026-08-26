// P2-I3-CLOSEOUT S3 — committed, idempotent DEMO SEED for the coherent multi-domain demo pack.
//
// One reproducible command builds a clean, believable demo stand with three finished steward
// journeys, driven ONLY through the public HTTP API against the REAL staging Keycloak — never a
// DB-owner forge of golden/decision rows. It is the committed replacement for the earlier ad-hoc
// diagnostic seed (which is removed by `node tools/staging.mjs reset --yes`).
//
// Reproducible demo (clean slate):
//   node tools/staging.mjs reset --yes
//   node tools/staging.mjs up            # rebuilds web (S2 frontend) + waits healthy + bootstraps roles
//   node tools/demo-seed.mjs             # this tool: publishes 3 models + seeds 3 domains + 3 journeys
//   node tools/demo-delivery.mjs         # tenant-bound Consumer Delivery of a published backoffice ref
//
// Idempotency (S3 exit item 14): re-running is safe. Models publish only when a published version with
// presentation is absent; source rows dedupe in the pipeline on (sourceSystem, externalId, checksum);
// admin config (source systems/objects/mappings) is reused when already present; the SoD change-request
// + publish step is skipped once the target master's latest publication decision is already PUBLISH
// (a read-only ledger check — never a write). No step fabricates golden/decision rows.
//
// Demo pack (stable ASCII model/source ids; the UI shows the business labels, not the ids):
//   Закупки / Поставщики        (domain procurement, entityType supplier)  — sources crm, erp
//   Оргструктура / Подразделения (domain backoffice,  entityType department) — sources zup, erp
//   Оргструктура / Должности     (domain backoffice,  entityType position)   — sources zup, erp
//
// Three journeys, all live through the real pipeline:
//   supplier  — a review-band duplicate pair, one open quality issue, one SoD change-request that is
//               independently approved+published (that same record is the explicitly published one).
//   department— CSV→mapping→ingest→golden: one department arriving from two sources merges to one golden.
//   position  — CSV→mapping→ingest→golden: a position arriving from two sources merges, its title/grade
//               diverge between sources, and the divergence stays visible through provenance.

import { randomUUID, createHash } from "node:crypto";
import { ENV_FILE, parseEnvFile, stagingPsql, STAGING } from "./staging.mjs";

// Staging host ports are parameterisable (Windows Hyper-V reserves 8080/8081 on some machines);
// defaults preserve the historical values.
const APP_PORT = process.env.STAGING_WEB_PORT || "8080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const APP = `http://localhost:${APP_PORT}`;
const KEYCLOAK = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const env = parseEnvFile(ENV_FILE);
for (const name of ["INTEGRATION_USER_PASSWORD", "INGEST_USER_PASSWORD", "REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD"]) {
  if (!env[name] || env[name].trim() === "") { console.error(`demo-seed: staging env missing ${name}`); process.exit(1); }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

// A deterministic UUID for idempotency keys, so a re-run reuses the same key (the command layer
// returns the same commandId instead of creating a duplicate). Pure function of its name.
function detUuid(name) {
  const h = createHash("sha256").update(`demo-seed:${name}`).digest("hex").slice(0, 32).split("");
  h[12] = "5"; // version 5 nibble
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16); // RFC-4122 variant
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

async function token(username, passwordVar) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: env[passwordVar], scope: "openid" });
  const r = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token request failed for ${username}: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function api(tok, method, path, body, idem) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") { headers["Idempotency-Key"] = idem ?? randomUUID(); headers["Content-Type"] = "application/json"; }
  const r = await fetch(`${APP}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const t = await r.text();
  return { status: r.status, body: t === "" ? null : JSON.parse(t) };
}

async function poll(description, probe, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(2500);
  }
  throw new Error(`timed out waiting for: ${description}`);
}

const report = { journeys: {}, models: {}, sources: {} };
function note(section, key, value) { (report[section] ??= {})[key] = value; }
function log(msg) { process.stdout.write(`[demo-seed] ${msg}\n`); }

// ---------------------------------------------------------------- published model definitions

const attr = (name, label, opts = {}) => ({
  name, type: opts.type ?? "string", required: opts.required === true,
  classification: opts.classification ?? "internal", searchable: opts.searchable !== false, label,
});

const supplierModel = {
  apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
  attributes: [
    attr("legalName", "Юридическое наименование", { required: true }),
    attr("taxId", "ИНН", { required: true, classification: "confidential" }),
    attr("region", "Регион"),
  ],
  presentation: { domainLabel: "Закупки", singularLabel: "Поставщик", pluralLabel: "Поставщики", titleAttribute: "legalName", listAttributes: ["taxId", "region"] },
  // taxId shared (blocking) + a name that only resembles -> lands in the REVIEW band (70 + ~ <30),
  // never auto-merges: a real duplicate to compare, not a silent join.
  matching: {
    blockingKeys: [["taxId"]],
    features: [{ id: "taxIdExact", version: 1, kind: "exact", weight: 70 }, { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 30 }],
    maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: { legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" }, taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" }, region: { id: "regionRecent", version: 1, kind: "mostRecent" } },
  quality: [
    { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Юридическое наименование обязательно" },
    { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "ИНН: 10 цифр" },
  ],
  approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" }] },
};

// Both backoffice models MUST carry the SAME domainLabel «Оргструктура» (V0037/V0038 domain-label
// invariant: every published model of one (tenant, domain) shares one normalized non-empty label).
const departmentModel = {
  apiVersion: "datapulse.io/v1", domain: "backoffice", entityType: "department", version: 1,
  attributes: [
    attr("name", "Наименование", { required: true }),
    attr("code", "Код", { required: true }),
    attr("costCenter", "Центр затрат"),
  ],
  presentation: { domainLabel: "Оргструктура", singularLabel: "Подразделение", pluralLabel: "Подразделения", titleAttribute: "name", listAttributes: ["code", "costCenter"] },
  // Same business code from two systems is the SAME unit -> exact match on code (100) auto-merges.
  matching: {
    blockingKeys: [["code"]],
    features: [{ id: "codeExact", version: 1, kind: "exact", weight: 100 }, { id: "nameSimilarity", version: 1, kind: "similarity", weight: 20 }],
    maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: { name: { id: "nameRecent", version: 1, kind: "mostRecent" }, code: { id: "codeRecent", version: 1, kind: "mostRecent" }, costCenter: { id: "costCenterRecent", version: 1, kind: "mostRecent" } },
  quality: [
    { id: "nameRequired", severity: "error", kind: "required", attribute: "name", message: "Наименование обязательно" },
    { id: "codeRequired", severity: "error", kind: "required", attribute: "code", message: "Код обязателен" },
  ],
  approvalPolicies: { departmentPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "departmentPublication" }] },
};

const positionModel = {
  apiVersion: "datapulse.io/v1", domain: "backoffice", entityType: "position", version: 1,
  attributes: [
    attr("title", "Наименование должности", { required: true }),
    attr("code", "Код", { required: true }),
    attr("departmentCode", "Подразделение"),
    attr("grade", "Грейд"),
  ],
  presentation: { domainLabel: "Оргструктура", singularLabel: "Должность", pluralLabel: "Должности", titleAttribute: "title", listAttributes: ["code", "departmentCode", "grade"] },
  matching: {
    blockingKeys: [["code"]],
    features: [{ id: "codeExact", version: 1, kind: "exact", weight: 100 }, { id: "titleSimilarity", version: 1, kind: "similarity", weight: 20 }],
    maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: { title: { id: "titleRecent", version: 1, kind: "mostRecent" }, code: { id: "codeRecent", version: 1, kind: "mostRecent" }, departmentCode: { id: "departmentCodeRecent", version: 1, kind: "mostRecent" }, grade: { id: "gradeRecent", version: 1, kind: "mostRecent" } },
  quality: [
    { id: "titleRequired", severity: "error", kind: "required", attribute: "title", message: "Наименование должности обязательно" },
    { id: "codeRequired", severity: "error", kind: "required", attribute: "code", message: "Код обязателен" },
  ],
  approvalPolicies: { positionPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "positionPublication" }] },
};

// Publish a model idempotently: skip when a published version already carries presentation.
async function ensureModel(tok, modelId, definition) {
  const detail = await api(tok, "GET", `/models/${modelId}`);
  if (detail.status === 200 && detail.body?.status === "published" && detail.body?.definition?.presentation !== undefined) {
    note("models", modelId, "already published (presentation present)");
    return;
  }
  const list = await api(tok, "GET", "/models");
  const existing = (list.body?.items ?? []).find((m) => m.modelId === modelId);
  if (existing === undefined) {
    const created = await api(tok, "POST", "/models", { modelId, definition }, detUuid(`model:${modelId}`));
    if (created.status !== 202) throw new Error(`model ${modelId} create -> ${created.status}: ${JSON.stringify(created.body)}`);
  } else {
    // append a new draft version carrying presentation, then publish it
    const created = await api(tok, "POST", "/models", { modelId, definition });
    if (created.status !== 202) throw new Error(`model ${modelId} new version -> ${created.status}: ${JSON.stringify(created.body)}`);
  }
  const base = await poll(`new draft version for ${modelId}`, async () => {
    const r = await api(tok, "GET", "/models");
    const m = (r.body?.items ?? []).find((x) => x.modelId === modelId);
    return m ? m.latestVersion : null;
  });
  const pub = await api(tok, "POST", `/models/${modelId}/publish`, { baseVersion: base, reason: `demo seed: publish ${modelId} model` }, detUuid(`publish:${modelId}:${base}`));
  if (pub.status !== 202) throw new Error(`model ${modelId} publish -> ${pub.status}: ${JSON.stringify(pub.body)}`);
  await poll(`published ${modelId} with presentation`, async () => {
    const r = await api(tok, "GET", `/models/${modelId}`);
    return r.status === 200 && r.body?.status === "published" && r.body?.definition?.presentation !== undefined ? true : null;
  });
  note("models", modelId, `published v${base} (${definition.presentation.domainLabel} / ${definition.presentation.pluralLabel})`);
  log(`model ${modelId} published (domain «${definition.presentation.domainLabel}»)`);
}

// ---------------------------------------------------------------- direct ingestion (supplier)

async function ingest(tok, sourceSystem, entityType, externalId, payload) {
  const r = await api(tok, "POST", "/source-records",
    { sourceSystem, sourceEntityType: entityType, externalId, schemaVersion: 1, payload, checksum: checksumOf(payload) },
    detUuid(`sr:${sourceSystem}:${externalId}`));
  if (r.status !== 202) throw new Error(`ingest ${externalId} -> ${r.status}: ${JSON.stringify(r.body)}`);
}

const findGolden = (tok, entityType, externalId) => async () => {
  const r = await api(tok, "GET", `/entities/${entityType}?externalId=${encodeURIComponent(externalId)}`);
  return (r.body?.items ?? [])[0] ?? null;
};

// ---------------------------------------------------------------- onboarding path (department/position)
// Reproduces exactly the API calls the CSV/mapping wizard makes: create source system -> add object with
// detected columns -> save + activate a mapping validated against the published model -> atomic batch load.

async function ensureSourceSystem(tok, name, connectionType) {
  const list = await api(tok, "GET", "/source-systems");
  const found = (list.body?.items ?? []).find((s) => s.name === name);
  if (found) return found.id;
  const created = await api(tok, "POST", "/source-systems", { name, connectionType, reason: `demo seed: подключение источника ${name}` }, detUuid(`srcsys:${name}`));
  if (created.status !== 202) throw new Error(`source system ${name} -> ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.commandId;
}

async function ensureSourceObject(tok, sysId, name, columns) {
  const list = await api(tok, "GET", `/source-systems/${sysId}/objects`);
  const found = (list.body?.items ?? []).find((o) => o.name === name);
  if (found) return found.id;
  const created = await api(tok, "POST", `/source-systems/${sysId}/objects`, { name, columns, reason: `demo seed: объект ${name}` }, detUuid(`srcobj:${sysId}:${name}`));
  if (created.status !== 202) throw new Error(`source object ${name} -> ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.commandId;
}

async function ensureMapping(tok, sourceObjectId, targetEntityType, mappings) {
  const active = await api(tok, "GET", `/mappings/active?sourceObjectId=${sourceObjectId}&targetEntityType=${targetEntityType}`);
  if (active.status === 200) return;
  const saved = await api(tok, "POST", "/mappings", { sourceObjectId, targetEntityType, mappings, reason: `demo seed: сопоставление -> ${targetEntityType}` }, detUuid(`map:${sourceObjectId}:${targetEntityType}`));
  if (saved.status !== 202) throw new Error(`mapping ${targetEntityType} -> ${saved.status}: ${JSON.stringify(saved.body)}`);
  const act = await api(tok, "POST", `/mappings/versions/${saved.body.commandId}/activate`, { reason: `demo seed: активация сопоставления -> ${targetEntityType}` }, detUuid(`mapact:${sourceObjectId}:${targetEntityType}`));
  if (act.status !== 202) throw new Error(`mapping activate ${targetEntityType} -> ${act.status}: ${JSON.stringify(act.body)}`);
}

async function loadBatch(tok, sourceSystem, entityType, records, reason) {
  const loadRecords = records.map((r) => ({ sourceEntityType: entityType, externalId: r.externalId, schemaVersion: 1, payload: r.payload, checksum: checksumOf(r.payload) }));
  const r = await api(tok, "POST", "/ingestion-batches/load", { sourceSystem, records: loadRecords, rejections: [], reason }, detUuid(`load:${sourceSystem}:${entityType}`));
  if (r.status !== 202) throw new Error(`batch load ${sourceSystem}/${entityType} -> ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.commandId;
}

// ---------------------------------------------------------------- SoD change-request + publish
// Author = executor-user, independent approver/publisher = reviewer-user (data_steward). Idempotent:
// skips when the master's latest publication decision is already PUBLISH (read-only ledger check).

function latestLedgerDecision(entityId) {
  const r = stagingPsql(`SELECT decision FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}' ORDER BY decision_seq DESC LIMIT 1`);
  return r.out === "" ? null : r.out;
}

async function changeRequestAndPublish(tokens, entityType, entity, anchorAttr, newValue, note1) {
  if (latestLedgerDecision(entity.entityId) === "PUBLISH") return { skipped: true };
  const current = await api(tokens.reviewer, "GET", `/entities/${entityType}/${entity.entityId}`);
  const cr = await api(tokens.executor, "POST", `/entities/${entity.entityId}/change-requests`, {
    baseVersion: current.body.version, reason: `demo seed: ${note1}`,
    changes: [{ op: "replace", path: `/${anchorAttr}`, value: newValue }],
  });
  if (cr.status !== 202) throw new Error(`change request (${note1}) -> ${cr.status}: ${JSON.stringify(cr.body)}`);
  const crId = cr.body.commandId;
  const submit = await api(tokens.executor, "POST", `/change-requests/${crId}/submit`, undefined);
  if (submit.status !== 202) throw new Error(`submit ${crId} -> ${submit.status}: ${JSON.stringify(submit.body)}`);
  // SoD: the author cannot approve or publish their own request.
  const selfApprove = await api(tokens.executor, "POST", `/change-requests/${crId}/approve`, { reason: "self-approval attempt (must be rejected)" });
  if (selfApprove.status < 400) throw new Error(`SoD breach: author self-approve accepted (${selfApprove.status})`);
  const approve = await api(tokens.reviewer, "POST", `/change-requests/${crId}/approve`, { reason: `demo seed: независимое подтверждение (${note1})` });
  if (approve.status !== 202) throw new Error(`approve ${crId} -> ${approve.status}: ${JSON.stringify(approve.body)}`);
  const selfPublish = await api(tokens.executor, "POST", `/change-requests/${crId}/publish`, undefined);
  if (selfPublish.status < 400) throw new Error(`SoD breach: author self-publish accepted (${selfPublish.status})`);
  const publish = await api(tokens.reviewer, "POST", `/change-requests/${crId}/publish`, undefined);
  if (publish.status !== 202) throw new Error(`publish ${crId} -> ${publish.status}: ${JSON.stringify(publish.body)}`);
  await poll(`ledger PUBLISH for ${note1}`, () => (latestLedgerDecision(entity.entityId) === "PUBLISH" ? true : null));
  return { skipped: false, crId, selfApprove: selfApprove.status, selfPublish: selfPublish.status };
}

// ---------------------------------------------------------------- journeys

async function supplierJourney(tokens) {
  log("supplier journey: review-band duplicate, quality issue, SoD change-request + publish");
  // Two понятных источника: crm + erp. A review-band pair (same ИНН, similar name), one malformed ИНН
  // (open quality issue), one clean record taken through SoD publish, plus two more realistic РФ orgs.
  const rows = [
    ["crm", "crm-supplier-vektor", { legalName: "ООО «Вектор»", taxId: "7704012345", region: "Москва" }],
    ["erp", "erp-supplier-vektor", { legalName: "ООО «Вектор Плюс»", taxId: "7704012345", region: "Москва" }],
    ["crm", "crm-supplier-kaskad", { legalName: "ООО «Каскад»", taxId: "77-BROKEN", region: "Казань" }],
    ["erp", "erp-supplier-romashka", { legalName: "ООО «Ромашка»", taxId: "7707083893", region: "Москва" }],
    ["crm", "crm-supplier-atlant", { legalName: "АО «Атлант»", taxId: "5029011223", region: "Московская область" }],
    ["erp", "erp-supplier-neva", { legalName: "ООО «Нева Логистик»", taxId: "7801456789", region: "Санкт-Петербург" }],
  ];
  for (const [src, ext, payload] of rows) await ingest(tokens.ingest, src, "supplier", ext, payload);

  const vektor = await poll("golden ООО Вектор", findGolden(tokens.reviewer, "supplier", "crm-supplier-vektor"));
  const kaskad = await poll("golden ООО Каскад", findGolden(tokens.reviewer, "supplier", "crm-supplier-kaskad"));
  const romashka = await poll("golden ООО Ромашка", findGolden(tokens.reviewer, "supplier", "erp-supplier-romashka"));

  const matchCase = await poll("open review-band match case", async () => {
    const r = await api(tokens.reviewer, "GET", "/match-cases?status=open&entityType=supplier&pageSize=50");
    return (r.body?.items ?? []).length > 0 ? r.body.items : null;
  });
  const qissue = await poll("open quality issue on malformed ИНН", async () => {
    const r = await api(tokens.reviewer, "GET", `/entities/supplier/${kaskad.entityId}/quality-issues?status=open`);
    const items = (r.body?.items ?? []).filter((i) => i.ruleId === "taxIdFormat");
    return items.length > 0 ? items : null;
  });

  const sod = await changeRequestAndPublish(tokens, "supplier", romashka, "legalName", "ООО «Ромашка Трейд»", "уточнение юридического наименования поставщика");

  note("journeys", "supplier", {
    goldenRecords: 6,
    reviewBandPair: `${vektor.displayName} ↔ ООО «Вектор Плюс» (общий ИНН 7704012345, открытое дело о дубле)`,
    openMatchCases: matchCase.length,
    qualityIssue: `${kaskad.displayName}: правило taxIdFormat (${qissue.length} открытая проблема)`,
    sodChangeRequest: sod.skipped ? "already published (idempotent skip)" : `CR ${sod.crId}: self-approve ${sod.selfApprove}, self-publish ${sod.selfPublish} отклонены; независимо одобрено+опубликовано`,
    publishedRecord: "ООО «Ромашка Трейд» — опубликована через SoD",
  });
}

async function departmentJourney(tokens) {
  log("department journey: CSV→mapping→ingest→golden, one unit from two sources merges");
  const cols = [{ name: "ext_id", type: "string" }, { name: "code", type: "string" }, { name: "name", type: "string" }, { name: "cost_center", type: "string" }];
  const mapping = [
    { sourceColumn: "ext_id", targetAttribute: "__externalId__" },
    { sourceColumn: "code", targetAttribute: "code", transform: "trim" },
    { sourceColumn: "name", targetAttribute: "name", transform: "trim" },
    { sourceColumn: "cost_center", targetAttribute: "costCenter", transform: "trim" },
  ];
  const zupSys = await ensureSourceSystem(tokens.integration, "1С:ЗУП", "csv-file");
  const erpSys = await ensureSourceSystem(tokens.integration, "ERP (SAP)", "rest-api");
  note("sources", "zup", `«1С:ЗУП» (${zupSys})`);
  note("sources", "erp", `«ERP (SAP)» (${erpSys})`);
  const zupObj = await ensureSourceObject(tokens.integration, zupSys, "Подразделения", cols);
  const erpObj = await ensureSourceObject(tokens.integration, erpSys, "Подразделения", cols);
  await ensureMapping(tokens.integration, zupObj, "department", mapping);
  await ensureMapping(tokens.integration, erpObj, "department", mapping);

  // Same business code FIN arrives from both systems (different names) -> exact-code auto-merge to one golden.
  await loadBatch(tokens.integration, "zup", "department", [
    { externalId: "zup-dept-fin", payload: { code: "FIN", name: "Финансовый департамент", costCenter: "CC-100" } },
    { externalId: "zup-dept-it", payload: { code: "IT", name: "Департамент информационных технологий", costCenter: "CC-200" } },
    { externalId: "zup-dept-proc", payload: { code: "PROC", name: "Отдел закупок", costCenter: "CC-300" } },
  ], "demo seed: выгрузка подразделений из 1С:ЗУП");
  await loadBatch(tokens.integration, "erp", "department", [
    { externalId: "erp-dept-fin", payload: { code: "FIN", name: "Финансы", costCenter: "CC-100" } },
    { externalId: "erp-dept-hr", payload: { code: "HR", name: "Управление персоналом", costCenter: "CC-400" } },
  ], "demo seed: выгрузка подразделений из ERP");

  const finZup = await poll("golden department FIN", findGolden(tokens.reviewer, "department", "zup-dept-fin"));
  const finErp = await poll("erp FIN merged into same master", async () => {
    const g = await findGolden(tokens.reviewer, "department", "erp-dept-fin")();
    return g && g.entityId === finZup.entityId ? g : null;
  });
  const srcs = await poll("FIN golden shows two sources", async () => {
    const r = await api(tokens.reviewer, "GET", `/entities/department/${finZup.entityId}/sources`);
    const systems = new Set((r.body?.items ?? []).map((m) => m.sourceSystem));
    return systems.has("zup") && systems.has("erp") ? [...systems] : null;
  });
  note("journeys", "department", {
    goldenRecords: "4 (FIN, IT, PROC, HR)",
    mergedPair: `code FIN: zup-dept-fin + erp-dept-fin → один эталон ${finErp.entityId} (${finZup.displayName})`,
    mergedSources: srcs.sort().join(", "),
  });
}

async function positionJourney(tokens) {
  log("position journey: CSV→mapping→ingest→golden, title/grade divergence visible via provenance");
  const cols = [{ name: "ext_id", type: "string" }, { name: "code", type: "string" }, { name: "title", type: "string" }, { name: "department_code", type: "string" }, { name: "grade", type: "string" }];
  const mapping = [
    { sourceColumn: "ext_id", targetAttribute: "__externalId__" },
    { sourceColumn: "code", targetAttribute: "code", transform: "trim" },
    { sourceColumn: "title", targetAttribute: "title", transform: "trim" },
    { sourceColumn: "department_code", targetAttribute: "departmentCode", transform: "trim" },
    { sourceColumn: "grade", targetAttribute: "grade", transform: "trim" },
  ];
  const zupSys = await ensureSourceSystem(tokens.integration, "1С:ЗУП", "csv-file");
  const erpSys = await ensureSourceSystem(tokens.integration, "ERP (SAP)", "rest-api");
  const zupObj = await ensureSourceObject(tokens.integration, zupSys, "Должности", cols);
  const erpObj = await ensureSourceObject(tokens.integration, erpSys, "Должности", cols);
  await ensureMapping(tokens.integration, zupObj, "position", mapping);
  await ensureMapping(tokens.integration, erpObj, "position", mapping);

  // Load zup first, then erp: same code CFO with DIFFERENT title+grade -> auto-merge, survivorship keeps
  // the most-recent (erp) while provenance still exposes both source values (the divergence).
  await loadBatch(tokens.integration, "zup", "position", [
    { externalId: "zup-pos-cfo", payload: { code: "CFO", title: "Финансовый директор", departmentCode: "FIN", grade: "G1" } },
    { externalId: "zup-pos-cto", payload: { code: "CTO", title: "Технический директор", departmentCode: "IT", grade: "G1" } },
    { externalId: "zup-pos-acc", payload: { code: "ACC", title: "Бухгалтер", departmentCode: "FIN", grade: "G4" } },
    { externalId: "zup-pos-dev", payload: { code: "DEV", title: "Разработчик", departmentCode: "IT", grade: "G3" } },
    { externalId: "zup-pos-proc", payload: { code: "PROCMGR", title: "Менеджер по закупкам", departmentCode: "PROC", grade: "G3" } },
  ], "demo seed: выгрузка должностей из 1С:ЗУП");
  await loadBatch(tokens.integration, "erp", "position", [
    { externalId: "erp-pos-cfo", payload: { code: "CFO", title: "Директор по финансам", departmentCode: "FIN", grade: "G2" } },
    { externalId: "erp-pos-hrd", payload: { code: "HRD", title: "Директор по персоналу", departmentCode: "HR", grade: "G2" } },
  ], "demo seed: выгрузка должностей из ERP");

  const cfo = await poll("golden position CFO", findGolden(tokens.reviewer, "position", "zup-pos-cfo"));
  await poll("erp CFO merged into same master", async () => {
    const g = await findGolden(tokens.reviewer, "position", "erp-pos-cfo")();
    return g && g.entityId === cfo.entityId ? g : null;
  });
  const view = await api(tokens.reviewer, "GET", `/entities/position/${cfo.entityId}`);
  const prov = (view.body?.provenance ?? []);
  const titleProv = prov.find((p) => p.attributePath === "/title" || p.attributePath === "title");
  const gradeProv = prov.find((p) => p.attributePath === "/grade" || p.attributePath === "grade");
  const sources = await api(tokens.reviewer, "GET", `/entities/position/${cfo.entityId}/sources`);
  const sourceSystems = [...new Set((sources.body?.items ?? []).map((m) => m.sourceSystem))].sort();
  note("journeys", "position", {
    goldenRecords: "6 (CFO, CTO, ACC, DEV, PROCMGR, HRD)",
    mergedPair: `code CFO: zup-pos-cfo + erp-pos-cfo → один эталон ${cfo.entityId}`,
    mergedSources: sourceSystems.join(", "),
    divergence: `title zup=«Финансовый директор» / erp=«Директор по финансам»; grade zup=G1 / erp=G2`,
    goldenTitleFromProvenance: titleProv ? `${titleProv.selectedValue} (источник ${titleProv.sourceSystem})` : "n/a",
    goldenGradeFromProvenance: gradeProv ? `${gradeProv.selectedValue} (источник ${gradeProv.sourceSystem})` : "n/a",
    goldenDisplayName: cfo.displayName,
  });
}

async function main() {
  const integration = await token("integration-user", "INTEGRATION_USER_PASSWORD");
  const ingest = await token("ingest-user", "INGEST_USER_PASSWORD");
  const reviewer = await token("reviewer-user", "REVIEWER_USER_PASSWORD");
  const executor = await token("executor-user", "EXECUTOR_USER_PASSWORD");
  const tokens = { integration, ingest, reviewer, executor };

  await ensureModel(integration, "supplier", supplierModel);
  await ensureModel(integration, "department", departmentModel);
  await ensureModel(integration, "position", positionModel);

  await supplierJourney(tokens);
  await departmentJourney(tokens);
  await positionJourney(tokens);

  process.stdout.write("\n=== DEMO SEED COMPLETE ===\n");
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.stdout.write("\nDEMO-SEED: OK\n");
}

main().catch((error) => {
  process.stderr.write(`\nDEMO-SEED FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
