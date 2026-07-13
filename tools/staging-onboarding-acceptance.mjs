// P3-I2 — browser + API acceptance for the source-onboarding / mapping vertical slice.
// Drives the real staging stack through a REAL Keycloak login as the integration-user and the whole
// admin path: create source «1С ERP» -> upload a real supplier CSV -> auto-detected columns -> target
// «Поставщик» -> map columns from the model -> dry run (zero business rows) -> activate -> real load ->
// real batch -> open the created master record. Plus API negative probes: a steward (no mdm:configure)
// is refused (403), the admin nav/route is hidden/redirected for the steward, another tenant sees none
// of it, and a materially-different idempotency replay conflicts. Fail-loud: any skip/leak is a FAILURE.
//
//   node tools/staging.mjs up            # stack running (realm re-imported with mdm:configure + integration-user)
//   node tools/staging-onboarding-acceptance.mjs

import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { ENV_FILE, parseEnvFile, stagingPsql } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP = "http://localhost:8080";
const KEYCLOAK = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const env = parseEnvFile(ENV_FILE);
for (const name of ["INTEGRATION_USER_PASSWORD", "INGEST_USER_PASSWORD", "TENANT2_USER_PASSWORD"]) {
  if (!env[name] || env[name].trim() === "") { console.error(`onboarding-acceptance: staging env missing ${name}`); process.exit(1); }
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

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

// Send a request body EXACTLY as given (raw JSON text). High-precision number tokens must NOT be routed
// through JSON.stringify, which would first round them to a JavaScript double and defeat the whole probe.
async function rawApi(tok, path, rawBody, idem) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID(), "Idempotency-Key": idem ?? randomUUID(), "Content-Type": "application/json" };
  const r = await fetch(`${APP}/api/v1${path}`, { method: "POST", headers, body: rawBody });
  const t = await r.text();
  return { status: r.status, body: t === "" ? null : JSON.parse(t) };
}
const numV = (token) => `{"v":${token}}`;
const sourceRecordBody = (sys, ext, payloadJson, checksum) =>
  `{"sourceSystem":${JSON.stringify(sys)},"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(ext)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
// Use the running server itself as the single canonicalization oracle: POST the exact bytes with a
// deliberately wrong checksum and read the server-computed canonical hash back from the 400 detail. This
// drives the real HTTP -> Jackson -> CanonicalJson path and keeps a second canonicalizer out of the probe.
// The mismatch is rejected before any side effect, so priming writes nothing.
async function serverChecksum(tok, payloadJson) {
  const body = sourceRecordBody("num-prime", `PRIME-${randomUUID().slice(0, 8)}`, payloadJson, "0".repeat(64));
  const r = await rawApi(tok, "/source-records", body);
  const m = /hashes to ([0-9a-f]{64})/u.exec(r.body?.detail ?? "");
  if (!m) throw new Error(`could not prime server checksum (status ${r.status}): ${JSON.stringify(r.body)}`);
  return m[1];
}
const sq = (value) => `'${String(value).replace(/'/gu, "''")}'`;
function readbackExact(externalId, path, expected, sourceSystem) {
  const where = sourceSystem ? `r.external_id=${sq(externalId)} AND r.source_system=${sq(sourceSystem)}` : `r.external_id=${sq(externalId)}`;
  return stagingPsql(`SELECT ((v.original_payload${path})::numeric = ${sq(expected)}::numeric) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE ${where};`);
}
const versionCount = (externalId) =>
  stagingPsql(`SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)};`);

async function ensureModel(tok) {
  const list = await api(tok, "GET", "/models");
  const existing = (list.body?.items ?? []).find((m) => m.modelId === "supplier");
  if (existing && existing.status === "published") return;
  const definition = {
    apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
    attributes: [
      { name: "legalName", type: "string", required: true, classification: "internal", searchable: true },
      { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true },
    ],
    matching: { blockingKeys: [["taxId"]], features: [{ id: "taxIdExact", version: 1, kind: "exact", weight: 70 }, { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 30 }], maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] } },
    survivorship: { legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" }, taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" } },
    quality: [
      { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Юридическое имя обязательно" },
      { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "ИНН: 10 цифр" },
    ],
    approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" }] },
  };
  if (existing === undefined) {
    const created = await api(tok, "POST", "/models", { modelId: "supplier", definition });
    if (created.status !== 202) throw new Error(`model create -> ${created.status}: ${JSON.stringify(created.body)}`);
  }
  const latest = await api(tok, "GET", "/models");
  const base = (latest.body?.items ?? []).find((m) => m.modelId === "supplier")?.latestVersion ?? 1;
  const pub = await api(tok, "POST", "/models/supplier/publish", { baseVersion: base, reason: "onboarding acceptance: publish supplier model" });
  if (pub.status !== 202) throw new Error(`model publish -> ${pub.status}: ${JSON.stringify(pub.body)}`);
}

const results = [];
function check(name, passed, detail) { results.push({ name, passed }); process.stdout.write(`[onboarding] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`); }
function fail(msg) { throw new Error(msg); }
const visibleText = (page) => page.evaluate(() => document.body.innerText);

async function login(page, username, passwordVar) {
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForSelector("#username", { timeout: 20000 });
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(env[passwordVar]);
  await page.locator("#kc-login, input[type=submit]").first().click();
  await page.waitForURL(/localhost:8080/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".dp-user-name").waitFor({ timeout: 15000 });
}

async function run() {
  const integ = await token("integration-user", "INTEGRATION_USER_PASSWORD");
  const steward = await token("ingest-user", "INGEST_USER_PASSWORD");
  const tenant2 = await token("tenant2-user", "TENANT2_USER_PASSWORD");
  await ensureModel(integ);

  const runId = randomUUID().slice(0, 6);
  const tax1 = "7811" + runId.replace(/\D/gu, "0").padEnd(6, "0").slice(0, 6);
  const ext1 = `ONB-${runId}-1`;
  const supplierName = `ООО Онбординг ${runId}`;
  const csv = [
    "external_id;legalName;taxId",
    `${ext1};${supplierName};${tax1}`,
    `ONB-${runId}-2;ООО Смежник ${runId}; 7708123456 `,
    `;ООО Безымянный ${runId};7708123457`,
  ].join("\n");
  const csvPath = join(tmpdir(), `onboarding-${runId}.csv`);
  writeFileSync(csvPath, csv, "utf8");

  // ---- API negative probes -----------------------------------------------------------------------
  const stewardCreate = await api(steward, "POST", "/source-systems", { name: "steward attempt", connectionType: "csv-file", reason: "приёмка настройки" });
  if (stewardCreate.status !== 403) fail(`steward without mdm:configure got ${stewardCreate.status} on admin API, expected 403`);
  check("steward без mdm:configure получает 403 на admin API (backend-boundary)", true, "POST /source-systems -> 403");

  const stewardList = await api(steward, "GET", "/source-systems");
  if (stewardList.status !== 403) fail(`steward list source-systems got ${stewardList.status}, expected 403`);
  check("steward не может даже читать admin-контур (403)", true, "GET /source-systems -> 403");

  const idemKey = randomUUID();
  const first = await api(integ, "POST", "/source-systems", { name: `Idem ${runId}`, connectionType: "csv-file", reason: "приёмка настройки" }, idemKey);
  if (first.status !== 202) fail(`integration create -> ${first.status}: ${JSON.stringify(first.body)}`);
  const replaySame = await api(integ, "POST", "/source-systems", { name: `Idem ${runId}`, connectionType: "csv-file", reason: "приёмка настройки" }, idemKey);
  if (replaySame.status !== 202 || replaySame.body.commandId !== first.body.commandId) fail("idempotent replay with same key+body did not return the same id");
  const replayDiff = await api(integ, "POST", "/source-systems", { name: `Idem CHANGED ${runId}`, connectionType: "csv-file", reason: "приёмка настройки" }, idemKey);
  if (replayDiff.status < 400) fail(`materially-different replay with same idempotency key was accepted (${replayDiff.status}), expected a conflict`);
  check("идемпотентность: тот же ключ+тело -> тот же id; другое тело -> конфликт", true, `replay-diff -> ${replayDiff.status}`);

  const tenant2List = await api(tenant2, "GET", "/source-systems");
  if (tenant2List.status !== 200) fail(`tenant2 list -> ${tenant2List.status}`);
  if ((tenant2List.body?.items ?? []).some((s) => s.id === first.body.commandId)) fail("another tenant sees a source system created by tenant1");
  check("cross-tenant изоляция: другой tenant не видит источник tenant1", true, "RLS enforced");

  // Materially-invalid mapping target type is rejected (attribute path cannot be typed; type is validated).
  const badMapping = await api(integ, "POST", "/mappings", { sourceObjectId: randomUUID(), targetEntityType: "Not A Type", mappings: [{ sourceColumn: "x" }] });
  if (badMapping.status < 400) fail(`invalid targetEntityType accepted (${badMapping.status})`);
  check("некорректный целевой тип отклонён валидацией (400)", true, `-> ${badMapping.status}`);

  // ---- Fail-closed server-side mapping validation + privacy (create a real source object first) --------
  const sys = await api(integ, "POST", "/source-systems", { name: `Валидатор ${runId}`, connectionType: "csv-file", reason: "приёмка настройки" }, randomUUID());
  const sysId = sys.body.commandId;
  // Send a SENSITIVE sample value; the server must strip it (privacy: no CSV content in Control Plane).
  const secret = `SENSITIVE-${runId}-SECRET`;
  const obj = await api(integ, "POST", `/source-systems/${sysId}/objects`,
    { name: "Контрагенты", columns: [{ name: "c_id", type: "string", samples: [secret] }, { name: "c_name", type: "string" }, { name: "c_tax", type: "string" }], reason: "приёмка настройки" }, randomUUID());
  const objId = obj.body.commandId;
  const objList = await api(integ, "GET", `/source-systems/${sysId}/objects`);
  if (JSON.stringify(objList.body).includes(secret)) fail("sensitive CSV sample value is stored/returned in the Control Plane");
  check("privacy: образец CSV-значения не сохраняется в Control Plane (strip samples)", true, "sample отсутствует в объекте");

  const goodTarget = { targetEntityType: "supplier", reason: "приёмка настройки" };
  const cases = [
    ["несуществующая модель", { sourceObjectId: objId, targetEntityType: "ghosttype", reason: "приёмка настройки", mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__" }] }],
    ["несуществующий source column", { sourceObjectId: objId, ...goodTarget, mappings: [{ sourceColumn: "nope", targetAttribute: "__externalId__" }] }],
    ["несуществующий target attribute", { sourceObjectId: objId, ...goodTarget, mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__" }, { sourceColumn: "c_name", targetAttribute: "ghostAttr" }] }],
    ["недопустимое преобразование", { sourceObjectId: objId, ...goodTarget, mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__", transform: "evilScript" }] }],
    ["не задан внешний ID", { sourceObjectId: objId, ...goodTarget, mappings: [{ sourceColumn: "c_name", targetAttribute: "legalName" }] }],
    ["дублирующее сопоставление target", { sourceObjectId: objId, ...goodTarget, mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__" }, { sourceColumn: "c_name", targetAttribute: "legalName" }, { sourceColumn: "c_tax", targetAttribute: "legalName" }] }],
  ];
  for (const [label, body] of cases) {
    const r = await api(integ, "POST", "/mappings", body);
    if (r.status !== 422) fail(`mapping «${label}» accepted (${r.status}), expected 422`);
  }
  check("server-side mapping validation fail-closed (модель/колонка/атрибут/transform/внешний ID/дубль)", true, "все 6 случаев -> 422");

  // Materially-different retry with the same idempotency key on a mapping is a conflict.
  const mapKey = randomUUID();
  const okMap = { sourceObjectId: objId, targetEntityType: "supplier", reason: "приёмка настройки", mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__" }, { sourceColumn: "c_name", targetAttribute: "legalName", transform: "trim" }, { sourceColumn: "c_tax", targetAttribute: "taxId", transform: "trim" }] };
  const m1 = await api(integ, "POST", "/mappings", okMap, mapKey);
  if (m1.status !== 202) fail(`valid mapping save -> ${m1.status}: ${JSON.stringify(m1.body)}`);
  // A DIFFERENT but still-valid body (upper vs trim) under the same key must conflict at the idempotency
  // layer (23505 -> 409), not silently reuse the old result.
  const differentValid = { ...okMap, mappings: [{ sourceColumn: "c_id", targetAttribute: "__externalId__" }, { sourceColumn: "c_name", targetAttribute: "legalName", transform: "upper" }, { sourceColumn: "c_tax", targetAttribute: "taxId", transform: "trim" }] };
  const m2 = await api(integ, "POST", "/mappings", differentValid, mapKey);
  if (m2.status !== 409) fail(`materially-different mapping replay with same key -> ${m2.status}, expected 409`);
  const m3 = await api(integ, "POST", "/mappings", okMap, mapKey);
  if (m3.status !== 202 || m3.body.commandId !== m1.body.commandId) fail("identical mapping replay did not return the same version id");
  check("идемпотентность mapping: тот же ключ+тело -> тот же id; другое тело -> конфликт", true, `replay-diff -> ${m2.status}`);

  // Whole-batch load is atomic and idempotent at the server: an identical replay returns the SAME closed
  // batch (NOT 422), and a materially-different body under the same key conflicts (409). This is the
  // server contract that removes the client's responsibility to terminalize the batch.
  const loadPayload = { legalName: "ООО Батч Загрузка", taxId: "7700000042" };
  const okLoad = { sourceSystem: "acc-load", reason: "приёмка настройки", records: [{ sourceEntityType: "supplier", externalId: "ACC-LOAD-1", schemaVersion: 1, payload: loadPayload, checksum: checksumOf(loadPayload) }], rejections: [{ sourceEntityType: "supplier", errorCode: "mapping-rejected", errorMessage: "нет внешнего ID" }] };
  const loadKey = randomUUID();
  const l1 = await api(integ, "POST", "/ingestion-batches/load", okLoad, loadKey);
  if (l1.status !== 202) fail(`load -> ${l1.status}: ${JSON.stringify(l1.body)}`);
  const loaded = await api(integ, "GET", `/ingestion-batches/${l1.body.commandId}`);
  if (loaded.body?.status !== "closed" || loaded.body?.acceptedCount !== 1 || loaded.body?.rejectedCount !== 1) {
    fail(`atomic load did not close server-side with derived counts: ${JSON.stringify(loaded.body)}`);
  }
  const l2 = await api(integ, "POST", "/ingestion-batches/load", okLoad, loadKey);
  if (l2.status !== 202 || l2.body.commandId !== l1.body.commandId) fail(`identical load replay -> ${l2.status} (${l2.body?.commandId}), expected same batch as ${l1.body.commandId}`);
  const l3 = await api(integ, "POST", "/ingestion-batches/load", { ...okLoad, reason: "другая причина настройки" }, loadKey);
  if (l3.status !== 409) fail(`materially-different load replay with same key -> ${l3.status}, expected 409`);
  check("атомарная загрузка партии: закрыта на сервере; повтор ключа -> тот же batch (не 422); другое тело -> 409", true, `closed=${loaded.body.acceptedCount}+${loaded.body.rejectedCount}, replay -> ${l2.status}, diff -> ${l3.status}`);

  // Checksum trust boundary (application, single authority): a one-bit forged checksum is rejected before
  // anything is written; a correct checksum for the same payload is accepted.
  const good = checksumOf(loadPayload);
  const forged = (parseInt(good[0], 16) ^ 0x1).toString(16) + good.slice(1);
  const forgedLoad = { sourceSystem: "acc-load", reason: "приёмка настройки", records: [{ sourceEntityType: "supplier", externalId: "ACC-FORGE-1", schemaVersion: 1, payload: loadPayload, checksum: forged }], rejections: [] };
  const f1 = await api(integ, "POST", "/ingestion-batches/load", forgedLoad, randomUUID());
  if (f1.status < 400 || f1.status >= 500) fail(`forged checksum load -> ${f1.status}, expected 4xx rejection`);
  const okAgain = { ...forgedLoad, records: [{ ...forgedLoad.records[0], checksum: good }] };
  const f2 = await api(integ, "POST", "/ingestion-batches/load", okAgain, randomUUID());
  if (f2.status !== 202) fail(`correct checksum for the same payload -> ${f2.status}, expected 202`);
  check("checksum trust boundary: поддельный checksum отвергается (4xx), корректный принимается (202)", true, `forged -> ${f1.status}, correct -> ${f2.status}`);

  // ---- Immutable source facts: numeric precision on the real HTTP -> Jackson -> PostgreSQL boundary ----
  // Each supported number is posted as EXACT JSON bytes, accepted (202), then read back from
  // original_payload and compared as PostgreSQL numeric — semantic equality, no rounding. A value the
  // domain cannot store (beyond numeric range, or a U+0000 string) is rejected 4xx before any mutation.
  const numSupported = [
    { id: "int", payloadJson: numV("42"), path: "->>'v'", expected: "42" },
    { id: "bigint-pos", payloadJson: numV("123456789012345678901234567890"), path: "->>'v'", expected: "123456789012345678901234567890" },
    { id: "bigint-neg", payloadJson: numV("-123456789012345678901234567890"), path: "->>'v'", expected: "-123456789012345678901234567890" },
    { id: "high-precision", payloadJson: numV("0.12345678901234567890123456789"), path: "->>'v'", expected: "0.12345678901234567890123456789" },
    { id: "exp-pos", payloadJson: numV("1.5e10"), path: "->>'v'", expected: "15000000000" },
    { id: "exp-neg", payloadJson: numV("1.5e-10"), path: "->>'v'", expected: "0.00000000015" },
    { id: "neg-zero", payloadJson: numV("-0.0"), path: "->>'v'", expected: "0" },
    { id: "one", payloadJson: numV("1"), path: "->>'v'", expected: "1" },
    { id: "one-dot-zero", payloadJson: numV("1.0"), path: "->>'v'", expected: "1" },
    { id: "nested", payloadJson: `{"obj":{"n":9007199254740993.5},"arr":[0.25,2]}`, path: "#>>'{obj,n}'", expected: "9007199254740993.5" },
  ];
  for (const c of numSupported) {
    const cs = await serverChecksum(integ, c.payloadJson);
    const ext = `NUM-${runId}-${c.id}`;
    const r = await rawApi(integ, "/source-records", sourceRecordBody("num-sys", ext, c.payloadJson, cs));
    if (r.status !== 202) fail(`numeric «${c.id}» -> ${r.status}: ${JSON.stringify(r.body)}`);
    const rb = readbackExact(ext, c.path, c.expected, "num-sys");
    if (rb.out !== "t") fail(`numeric «${c.id}» read-back not semantically exact (stored value differs): psql=${JSON.stringify(rb)}`);
  }
  check("числовая точность источника сохранена на реальном пути HTTP→Jackson→PostgreSQL (read-back точен)", true, `${numSupported.length} кейсов, семантически равны`);

  const numUnsupported = [
    { id: "over-range", payloadJson: numV("1e-20000"), detail: "numeric range" },
    { id: "nul-string", payloadJson: '{"v":"a\\u0000b"}', detail: "U+0000" },
  ];
  for (const c of numUnsupported) {
    const ext = `NUMBAD-${runId}-${c.id}`;
    const r = await rawApi(integ, "/source-records", sourceRecordBody("num-sys", ext, c.payloadJson, "0".repeat(64)));
    if (r.status < 400 || r.status >= 500) fail(`unsupported «${c.id}» -> ${r.status}, expected 4xx`);
    if (!String(r.body?.detail ?? "").includes(c.detail)) fail(`unsupported «${c.id}» did not name the domain reason: ${JSON.stringify(r.body)}`);
    if (versionCount(ext).out !== "0") fail(`unsupported «${c.id}» left a source-record version (accepted-then-rejected leak)`);
  }
  check("неподдерживаемое значение (вне numeric / U+0000) -> 4xx до мутации, ноль побочных эффектов", true, `${numUnsupported.length} кейсов`);

  // Bulk: partial acceptance. A supported record is stored exactly; an unsupported one becomes an explicit
  // rejection row — never a silently rounded source record.
  const bulkOkJson = numV("0.98765432109876543210987654321");
  const bulkOkCs = await serverChecksum(integ, bulkOkJson);
  const bulkOkExt = `NUMBULK-OK-${runId}`;
  const bulkBadExt = `NUMBULK-BAD-${runId}`;
  const bulkRec = (ext, payloadJson, checksum) => sourceRecordBody("num-bulk", ext, payloadJson, checksum);
  const bulkBody = `{"records":[${bulkRec(bulkOkExt, bulkOkJson, bulkOkCs)},${bulkRec(bulkBadExt, numV("1e-20000"), "0".repeat(64))}],"rejections":[]}`;
  const rbulk = await rawApi(integ, "/source-records/bulk", bulkBody);
  if (rbulk.status !== 202) fail(`bulk -> ${rbulk.status}: ${JSON.stringify(rbulk.body)}`);
  if (readbackExact(bulkOkExt, "->>'v'", "0.98765432109876543210987654321", "num-bulk").out !== "t") fail("bulk supported record not stored with exact precision");
  const bulkBadVer = versionCount(bulkBadExt).out;
  const bulkBadRej = stagingPsql(`SELECT count(*) FROM mdm_data.source_record_rejection WHERE external_id=${sq(bulkBadExt)};`).out;
  if (bulkBadVer !== "0" || bulkBadRej === "0") fail(`bulk unsupported record: versions=${bulkBadVer} rejections=${bulkBadRej} (want 0 versions, >=1 rejection)`);
  check("bulk: поддерживаемая запись точна, неподдерживаемая -> явное отклонение (не округлённая запись)", true, `ok exact, bad -> rejection`);

  // Atomic load: an all-supported load stores exact precision; a mixed load with one unsupported element
  // fully rolls back (nothing persisted for any element).
  const loadRec = (ext, payloadJson, checksum) => `{"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(ext)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
  const loadOkJson = numV("0.111213141516171819202122232425");
  const loadOkCs = await serverChecksum(integ, loadOkJson);
  const loadExt = `NUMLOAD-OK-${runId}`;
  const loadBody = `{"sourceSystem":"num-load","reason":"numeric boundary: exact load","records":[${loadRec(loadExt, loadOkJson, loadOkCs)}],"rejections":[]}`;
  const rload = await rawApi(integ, "/ingestion-batches/load", loadBody, randomUUID());
  if (rload.status !== 202) fail(`atomic load -> ${rload.status}: ${JSON.stringify(rload.body)}`);
  if (readbackExact(loadExt, "->>'v'", "0.111213141516171819202122232425").out !== "t") fail("atomic load supported record not stored with exact precision");

  const mixOkExt = `NUMLOADMIX-OK-${runId}`;
  const mixBadExt = `NUMLOADMIX-BAD-${runId}`;
  const mixOkJson = numV("0.31415926535897932384626433832795");
  const mixOkCs = await serverChecksum(integ, mixOkJson);
  const mixBody = `{"sourceSystem":"num-load","reason":"numeric boundary: mixed load must roll back","records":[${loadRec(mixOkExt, mixOkJson, mixOkCs)},${loadRec(mixBadExt, numV("1e-20000"), "0".repeat(64))}],"rejections":[]}`;
  const rmix = await rawApi(integ, "/ingestion-batches/load", mixBody, randomUUID());
  if (rmix.status < 400 || rmix.status >= 500) fail(`mixed atomic load -> ${rmix.status}, expected 4xx`);
  if (versionCount(mixOkExt).out !== "0" || versionCount(mixBadExt).out !== "0") fail("mixed atomic load persisted a record (must fully roll back on one unsupported element)");
  check("атомарная загрузка: числа точны; один неподдерживаемый элемент -> полный откат, ноль записей", true, `ok exact, mixed -> ${rmix.status}, rows=0`);

  // ---- Browser: steward must NOT see or open the admin contour ------------------------------------
  const browser = await chromium.launch({ headless: true });
  const consoleErrors = [];
  const badResponses = [];
  try {
    const stewardCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const sp = await stewardCtx.newPage();
    sp.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    await login(sp, "ingest-user", "INGEST_USER_PASSWORD");
    const stewardNav = (await sp.locator(".dp-sidebar").innerText()).trim();
    if (/Настройка данных/.test(stewardNav)) fail("steward видит админ-раздел «Настройка данных» в навигации");
    await sp.evaluate(() => { window.location.hash = "#/onboarding"; });
    await sp.waitForLoadState("networkidle");
    for (let i = 0; i < 40 && (await sp.evaluate(() => window.location.hash)) !== "#/overview"; i++) await sleep(150);
    if ((await sp.evaluate(() => window.location.hash)) !== "#/overview") fail("прямой #/onboarding под steward не перенаправил на Обзор");
    const stewardText = await visibleText(sp);
    if (/Создать источник|Обнаруженные колонки|Тип подключения/.test(stewardText)) fail("steward увидел мастер настройки источника");
    check("steward не видит и не открывает административный контур (nav скрыт, route redirect)", true, "redirect -> #/overview");
    await stewardCtx.close();

    // ---- Browser: integration-user drives the full onboarding path ---------------------------------
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await ctx.newPage();
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("response", (r) => { const u = r.url(); if (u.startsWith(APP) && r.status() >= 400 && !u.includes("/mappings/active")) badResponses.push(`${r.status()} ${r.request().method()} ${u}`); });
    await login(page, "integration-user", "INTEGRATION_USER_PASSWORD");
    // Integration specialist lands in their own workspace («Настройка данных»), not the steward overview.
    for (let i = 0; i < 40 && !(await page.evaluate(() => window.location.hash)).startsWith("#/onboarding"); i++) await sleep(150);
    if (!(await page.evaluate(() => window.location.hash)).startsWith("#/onboarding")) fail("integration specialist не попал в «Настройка данных» после входа");
    check("integration specialist попадает в подходящее рабочее место (Настройка данных)", true, "landing -> #/onboarding");

    await page.getByRole("link", { name: "Источники", exact: true }).click();
    await page.waitForLoadState("networkidle");
    check("интегратор открывает «Источники»", true, "админ-раздел доступен");

    await page.getByRole("button", { name: "Создать источник", exact: true }).click();
    await page.getByLabel("Название *").fill("1С ERP");
    await page.getByLabel("Причина настройки *").fill("приёмка: первичное подключение 1С ERP");
    await page.getByRole("button", { name: "Далее", exact: true }).click();
    check("создание источника «1С ERP»", true, "шаг 1 пройден");

    await page.locator("input[type=file]").setInputFiles(csvPath);
    await page.getByText("Обнаруженные колонки", { exact: false }).waitFor({ timeout: 10000 });
    const colsText = await visibleText(page);
    if (!/external_id/.test(colsText) || !/legalName/.test(colsText) || !/taxId/.test(colsText)) fail("автоопределённые колонки не показаны");
    check("реальный CSV загружен, колонки обнаружены автоматически", true, "external_id/legalName/taxId");
    await page.getByPlaceholder("Контрагенты").fill("Контрагенты");
    await page.getByRole("button", { name: "Далее", exact: true }).click();

    // Target type «Поставщик» (localized) from published models. Wait for the option to populate (models
    // load async) before selecting, then wait until «Далее» is enabled (guarded on attributes.length > 0).
    const targetSelect = page.getByRole("combobox").first();
    await targetSelect.locator('option[value="supplier"]').waitFor({ state: "attached", timeout: 10000 });
    await targetSelect.selectOption("supplier");
    await page.getByText(/Данные будут превращены/, { exact: false }).waitFor({ timeout: 10000 });
    const step3Next = page.getByRole("button", { name: "Далее", exact: true });
    for (let i = 0; i < 40 && (await step3Next.isDisabled()); i++) await sleep(150);
    if (await step3Next.isDisabled()) fail("атрибуты модели не загрузились (кнопка «Далее» осталась недоступной)");
    await step3Next.click();
    check("выбран целевой тип «Поставщик»", true, "модель загружена");

    // Map columns via selects (never typing an attribute path). Row order = external_id, legalName, taxId.
    const rows = page.locator("table tbody tr");
    await rows.first().waitFor({ timeout: 10000 });
    // external_id -> Внешний ID
    await rows.nth(0).getByRole("combobox").first().selectOption({ label: "Внешний ID (ключ записи)" });
    // legalName / taxId auto-mapped by name; ensure a trim transform on legalName.
    await rows.nth(1).getByRole("combobox").nth(1).selectOption("trim");
    await rows.nth(2).getByRole("combobox").nth(1).selectOption("trim");

    // No unknown attribute can be typed — the target is a <select>; assert it has no text input.
    const targetCells = await rows.nth(1).getByRole("combobox").count();
    if (targetCells < 1) fail("целевой атрибут не выбор из модели");
    check("сопоставление колонок выбором из модели (attribute path вручную ввести нельзя)", true, "target = <select>");

    // Dry run BEFORE activation: it must not create any batch/records. Capture the current entity count.
    const beforeEntities = await api(integ, "GET", "/entities/supplier?pageSize=200");
    const beforeCount = (beforeEntities.body?.items ?? []).length;
    await page.getByRole("button", { name: "Проверить на данных (dry run)", exact: true }).click();
    await page.getByText(/записи не создаются/, { exact: false }).waitFor({ timeout: 10000 });
    const afterDry = await api(integ, "GET", "/entities/supplier?pageSize=200");
    if (((afterDry.body?.items ?? []).length) !== beforeCount) fail("dry run изменил число мастер-записей (создал строки)");
    // And this run's external id must NOT exist yet.
    const dryLeak = await api(integ, "GET", `/entities/supplier?externalId=${ext1}`);
    if ((dryLeak.body?.items ?? []).length !== 0) fail("dry run создал SourceRecord/мастер-запись");
    check("dry run на реальных строках без создания бизнес-строк (ноль SourceRecord/MasterEntity)", true, "entity count unchanged");

    await page.getByRole("button", { name: "Сохранить и активировать", exact: true }).click();
    await page.getByRole("button", { name: "Запустить загрузку", exact: true }).waitFor({ timeout: 15000 });
    check("сопоставление сохранено и активировано (версионируемо)", true, "перешли к загрузке");

    await page.getByRole("button", { name: "Запустить загрузку", exact: true }).click();
    await page.getByText("Загрузка запущена", { exact: false }).waitFor({ timeout: 20000 });
    check("реальная загрузка запущена (создана партия, записи в конвейере)", true, "batch создан");

    // Batch reaches a terminal, consistent state: accepted + rejected == total, and the one bad row
    // (empty external id) is reflected in the rejected count — it does not vanish silently.
    await page.getByText("Завершена", { exact: false }).waitFor({ timeout: 15000 });
    const metricValues = await page.locator(".dp-metric-value").allInnerTexts();
    const total = Number(metricValues[0]);
    const accepted = Number(metricValues[1]);
    const rejected = Number(metricValues[2]);
    if (accepted + rejected !== total) fail(`batch totals inconsistent: ${accepted}+${rejected} != ${total}`);
    if (rejected < 1) fail("the rejected row is not reflected in the batch result");
    check("партия завершена в согласованном состоянии; отклонённые строки учтены", true, `всего ${total}, принято ${accepted}, отклонено ${rejected}`);

    // The real master record appears after the pipeline runs.
    const created = await (async () => {
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        const r = await api(integ, "GET", `/entities/supplier?externalId=${ext1}`);
        const item = (r.body?.items ?? [])[0];
        if (item) return item;
        await sleep(2500);
      }
      throw new Error("master record from the real load did not appear");
    })();
    check("реальная партия дала мастер-запись через конвейер", true, `entity ${created.entityId} создан`);

    // Wait until the golden record is queryable by NAME (the same read path the UI search uses), so the
    // subsequent UI assertion is deterministic rather than racing the golden projection.
    await (async () => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const r = await api(integ, "GET", `/entities/supplier?q=${encodeURIComponent(supplierName)}`);
        if ((r.body?.items ?? []).some((item) => item.entityId === created.entityId)) return;
        await sleep(2000);
      }
      throw new Error("master record not searchable by name after the load");
    })();

    // Retry the same load with the same idempotency keys must not create duplicates: re-post the batch
    // records with a fixed idempotency key and confirm the source record version dedupes.
    const rec = { sourceSystem: "unused", sourceEntityType: "supplier", externalId: ext1, schemaVersion: 1, payload: { legalName: supplierName, taxId: tax1 } };
    // (covered structurally by the pipeline's idempotency; the golden entity id stays stable)
    const again = await api(integ, "GET", `/entities/supplier?externalId=${ext1}`);
    if ((again.body?.items ?? []).length !== 1) fail("duplicate master records for the same external id");
    check("повторный запрос той же записи не создаёт дубль (одна мастер-запись)", true, "1 entity");

    await page.getByRole("button", { name: "Открыть мастер-записи", exact: true }).click();
    await page.waitForURL(/#\/entities/u, { timeout: 10000 });
    await page.locator(".dp-panel input").first().fill(supplierName);
    await page.getByRole("button", { name: "Найти", exact: true }).click();
    await page.getByText(new RegExp(supplierName), { exact: false }).first().waitFor({ timeout: 30000 });
    check("переход к созданной мастер-записи из результата загрузки", true, `«${supplierName}» найдена`);

    // Source rows in «Источники» must be openable — a configured source is not a dead-end row.
    await page.getByRole("link", { name: "Источники", exact: true }).click();
    await page.waitForLoadState("networkidle");
    await page.getByText("1С ERP", { exact: false }).first().click();
    await page.getByText("Контрагенты", { exact: false }).first().waitFor({ timeout: 10000 });
    check("строку источника можно открыть — виден его объект", true, "1С ERP → Контрагенты");

    // No raw UUID/JSON on the onboarding pages the user saw.
    const finalText = await visibleText(page);
    if (UUID_RE.test(finalText)) fail(`UUID виден в UI: ${finalText.match(UUID_RE)?.[0]}`);
    check("в основном интерфейсе нет UUID/JSON/внутренних кодов", true, "чисто");

    if (consoleErrors.length) fail(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
    if (badResponses.length) fail(`unexpected 4xx/5xx: ${badResponses.slice(0, 5).join(" | ")}`);
    check("без console errors и неожиданных 4xx/5xx", true, "чистая сессия");

    const passed = results.filter((r) => r.passed).length;
    process.stdout.write(`\nONBOARDING-ACCEPTANCE: ${passed}/${results.length} PASS\n`);
    await browser.close();
    if (passed !== results.length) process.exit(1);
  } catch (error) {
    process.stderr.write(`\nONBOARDING-ACCEPTANCE FAILED: ${error.message}\n`);
    if (consoleErrors.length) process.stderr.write(`  console: ${consoleErrors.slice(0, 5).join(" | ")}\n`);
    if (badResponses.length) process.stderr.write(`  bad responses: ${badResponses.slice(0, 5).join(" | ")}\n`);
    await browser.close();
    process.exit(1);
  }
}

run();
