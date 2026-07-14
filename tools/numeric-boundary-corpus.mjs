// Numeric-fidelity HTTP -> Jackson -> validation -> gateway -> PostgreSQL -> read-back corpus.
//
// Shared, transport-agnostic gate body: the caller injects postRaw() (real HTTP against a running app),
// dbQuery() (psql read-back against that app's PostgreSQL) and the tenantId the ingest token carries; this
// module drives the INDEPENDENT golden vectors (tools/numeric-golden-vectors.json) plus the two public
// numeric-domain boundaries directly inside/outside, on BOTH axes:
//
//   * MAGNITUDE (PostgreSQL numeric): at most 131072 integer digits and 16383 fraction digits. Reachable via
//     exponent notation in a compact token, decided by the numeric validator (kernel JsonValueDomain).
//   * DIGIT COUNT (production Jackson maxNumberLength, default 1000): the total number of DIGIT characters in
//     one number literal — integer + fraction + exponent digits combined — is at most 1000. The sign, the
//     decimal point, 'e'/'E' and the exponent sign are NOT counted (verified on the wired production mapper:
//     -<1000 digits> and <999 digits>e1 pass; <1000 digits>e0 and <1000 digits>.5 fail). Decided by the
//     PARSER, before the numeric validator — a DIFFERENT rejection category, honestly asserted as such.
//
// Independence (no self-oracle): the checksum sent for EVERY case — accepted AND rejected — is the sha256 of
// the fixed canonical string (from the vectors file, or constructed here for the boundary vectors). It is
// NEVER read from the server's response and NEVER produced by a live CanonicalJson call. Because the app
// checks JsonValueDomain BEFORE the checksum, a magnitude-negative case sent WITH its correct checksum can
// only be rejected by the numeric validator: if that validator ever regressed, the correct checksum would
// match and the value would be ACCEPTED (202) — turning the test red, not green.
//
// Exact categories (not "any 4xx"): each rejected case asserts its precise error category from the real
// response body — numeric-domain (ProblemDetail title "Invalid request" + a domain detail, never "checksum
// mismatch") or parser-limit (Spring's default body-not-readable error: "error":"Bad Request", no ProblemDetail
// "detail"/"type").
//
// Exact side effects (tenant-scoped): every read-back query is scoped to the caller's tenantId. Each request
// carries a unique correlation id, idempotency key and externalId, so side effects are asserted exactly per
// table: source_record, source_record_version, source_record_rejection (by externalId), command_receipt (by
// idempotency key), audit_event and outbox_event (by correlation id), and ingestion_batch (by a before/after
// count where it applies). An accepted single append leaves source_record=1, version=1, receipt=1, audit>=1,
// outbox>=1, rejection=0. A rejected value leaves ZERO in all of them. Bulk is NOT zero-side-effect: its
// unsupported record leaves an ALLOWED explicit rejection row (=1) and no version; bulk writes no receipt.
// Atomic load creates exactly one batch on success and rolls it (and everything else) back on any bad element.
//
// Corpus integrity (not a count): the set of file-vector IDs must EXACTLY equal EXPECTED_FILE_IDS, and the set
// of checks actually executed must EXACTLY equal MANDATORY_IDS. A missing, duplicated, renamed or unexpected
// ID turns the gate red.
//
// Consumed by tools/numeric-boundary-staging.mjs (proof against the running staging stack) and, once the
// human installs the proposed bundle (tools/proposed/), by tools/e2e-phase1.mjs — making it mandatory and
// fail-loud in local full-gate (stage 7 e2e) and the CI e2e job.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const md5Hex = (s) => createHash("md5").update(s, "utf8").digest("hex");
const sq = (v) => `'${String(v).replace(/'/gu, "''")}'`;

// The 16 independent golden vectors that MUST be present in tools/numeric-golden-vectors.json — exactly this
// set, no more, no less. Removing, renaming or adding a file vector fails the integrity check below.
const EXPECTED_FILE_IDS = [
  "int-small", "bigint-pos", "bigint-neg", "high-precision", "exp-pos", "exp-neg",
  "neg-zero", "zero", "one", "one-dot-zero", "trailing-zeros",
  "zero-large-pos-scale", "zero-large-neg-scale", "nested", "unicode-control", "nul-string",
];

// The complete set of check IDs this corpus MUST execute — file vectors + constructed boundary vectors +
// composite scenarios. The run asserts the executed set equals this exactly.
const MANDATORY_IDS = [
  ...EXPECTED_FILE_IDS,
  "pg-int-inside", "pg-int-outside",
  "pg-frac-inside", "pg-frac-outside",
  "sig-digits-inside", "sig-digits-outside",
  "bulk-partial", "atomic-exact-load", "atomic-rollback-load",
];

export function loadVectors(root) {
  const parsed = JSON.parse(readFileSync(join(root, "tools", "numeric-golden-vectors.json"), "utf8"));
  if (!parsed.vectors?.length) throw new Error("numeric corpus: golden vectors file missing or empty");
  const ids = parsed.vectors.map((v) => v.id);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`numeric corpus: duplicate golden-vector id ${id}`);
    seen.add(id);
  }
  const missing = EXPECTED_FILE_IDS.filter((id) => !seen.has(id));
  const unexpected = ids.filter((id) => !EXPECTED_FILE_IDS.includes(id));
  if (missing.length || unexpected.length) {
    throw new Error(`numeric corpus: golden-vector set tampered (missing=[${missing}], unexpected=[${unexpected}])`);
  }
  return parsed.vectors;
}

// Boundary vectors on both axes. Their canonical forms are too large to keep in the JSON file, so they are
// constructed here from the exact CanonicalJson rendering (BigDecimal -> stripTrailingZeros().toPlainString();
// BigInteger -> toString()); the sha is a hash of that fixed constructed string, still independent of the
// server. Each carries the exact rejection category to assert for the negative cases.
function boundaryVectors() {
  const intInsideCanonical = `{"v":9${"0".repeat(131071)}}`;   // 9e131071 = 131072 integer digits (PG numeric max)
  const intOutsideCanonical = `{"v":9${"0".repeat(131072)}}`;  // 9e131072 = 131073 integer digits (one over)
  const fracInsideCanonical = `{"v":0.${"0".repeat(16382)}1}`; // 1E-16383 = 16383 fraction digits (PG numeric max)
  const fracOutsideCanonical = `{"v":0.${"0".repeat(16383)}1}`;// 1E-16384 = 16384 fraction digits (one over)
  const sigInsideDigits = "9".repeat(1000);                    // 1000 digit chars == Jackson maxNumberLength
  const sigOutsideDigits = "9".repeat(1001);                   // 1001 digit chars, one over the parser limit
  const sigInsideCanonical = `{"v":${sigInsideDigits}}`;
  const sigOutsideCanonical = `{"v":${sigOutsideDigits}}`;
  return {
    intInside: { id: "pg-int-inside", raw: `{"v":9e131071}`, canonical: intInsideCanonical, sha256: sha256Hex(intInsideCanonical), accept: true, expected: "9e131071" },
    intOutside: { id: "pg-int-outside", raw: `{"v":9e131072}`, canonical: intOutsideCanonical, sha256: sha256Hex(intOutsideCanonical), accept: false, category: "numeric-domain", detailIncludes: "numeric range" },
    fracInside: { id: "pg-frac-inside", raw: `{"v":1E-16383}`, canonical: fracInsideCanonical, sha256: sha256Hex(fracInsideCanonical), accept: true, expected: "1E-16383" },
    fracOutside: { id: "pg-frac-outside", raw: `{"v":1E-16384}`, canonical: fracOutsideCanonical, sha256: sha256Hex(fracOutsideCanonical), accept: false, category: "numeric-domain", detailIncludes: "numeric range" },
    sigInside: { id: "sig-digits-inside", raw: `{"v":${sigInsideDigits}}`, canonical: sigInsideCanonical, sha256: sha256Hex(sigInsideCanonical), accept: true, expected: sigInsideDigits },
    sigOutside: { id: "sig-digits-outside", raw: `{"v":${sigOutsideDigits}}`, canonical: sigOutsideCanonical, sha256: sha256Hex(sigOutsideCanonical), accept: false, category: "parser-limit" },
  };
}

// Assert an exact rejection category from the real HTTP response body — never merely "some 4xx".
function assertRejectionCategory(id, r, category, detailIncludes) {
  if (r.status !== 400) throw new Error(`${id}: expected 400, got ${r.status}: ${JSON.stringify(r.body)}`);
  const body = r.body ?? {};
  if (category === "numeric-domain") {
    if (body.title !== "Invalid request" || typeof body.detail !== "string") {
      throw new Error(`${id}: expected a numeric-domain ProblemDetail, got ${JSON.stringify(body)}`);
    }
    if (body.detail.includes("checksum mismatch")) {
      throw new Error(`${id}: rejected by CHECKSUM, not the numeric validator (correct checksum must reach the domain check): ${body.detail}`);
    }
    if (!body.detail.includes(detailIncludes)) {
      throw new Error(`${id}: numeric-domain detail missing "${detailIncludes}": ${body.detail}`);
    }
  } else if (category === "parser-limit") {
    if (body.error !== "Bad Request" || body.detail !== undefined || body.type !== undefined) {
      throw new Error(`${id}: expected a parser-limit (body-not-readable) error, got ${JSON.stringify(body)}`);
    }
  } else {
    throw new Error(`${id}: unknown category ${category}`);
  }
}

export async function runNumericBoundaryCorpus({ root, postRaw, dbQuery, tenantId, sourceSystem = "num-fact", runId, log = () => {} }) {
  if (!tenantId) throw new Error("numeric corpus: tenantId is required so every read-back is tenant-scoped");
  const vectors = loadVectors(root);
  const accepted = vectors.filter((v) => v.accept);
  const rejected = vectors.filter((v) => !v.accept);
  const b = boundaryVectors();

  const executed = new Set();
  const record = (id) => {
    if (executed.has(id)) throw new Error(`numeric corpus: check ${id} ran twice`);
    executed.add(id);
  };

  const T = tenantId;
  const ext = (id) => `NUM-${runId}-${id}`;
  const singleBody = (system, externalId, payloadJson, checksum) =>
    `{"sourceSystem":${JSON.stringify(system)},"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
  const num1 = (sql) => Number(dbQuery(sql).trim());

  // --- tenant-scoped side-effect counters ---
  const srCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record WHERE tenant_id=${sq(T)} AND external_id=${sq(externalId)};`);
  const versionCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id AND r.tenant_id=v.tenant_id WHERE v.tenant_id=${sq(T)} AND r.external_id=${sq(externalId)};`);
  const rejectionCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record_rejection WHERE tenant_id=${sq(T)} AND external_id=${sq(externalId)};`);
  const receiptCount = (idem) => num1(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND idempotency_key=${sq(idem)};`);
  const auditCount = (corr) => num1(`SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)};`);
  const outboxCount = (corr) => num1(`SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)};`);
  const batchCount = () => num1(`SELECT count(*) FROM mdm_data.ingestion_batch WHERE tenant_id=${sq(T)} AND source_system=${sq(sourceSystem)};`);
  const numericEqual = (externalId, path, expected) =>
    dbQuery(`SELECT ((v.original_payload${path})::numeric = ${sq(expected)}::numeric) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id AND r.tenant_id=v.tenant_id WHERE v.tenant_id=${sq(T)} AND r.external_id=${sq(externalId)} AND r.source_system=${sq(sourceSystem)};`).trim();

  const ids = () => ({ correlationId: randomUUID(), idempotencyKey: randomUUID() });
  const eq = (label, got, want) => { if (got !== want) throw new Error(`${label}: expected ${want}, got ${got}`); };
  const ge = (label, got, want) => { if (got < want) throw new Error(`${label}: expected >= ${want}, got ${got}`); };

  // A rejected value must leave ZERO side effects in every table, tenant-scoped.
  const assertNoSideEffects = (label, externalId, corr, idem) => {
    eq(`${label}: source_record`, srCount(externalId), 0);
    eq(`${label}: version`, versionCount(externalId), 0);
    eq(`${label}: rejection`, rejectionCount(externalId), 0);
    eq(`${label}: receipt`, receiptCount(idem), 0);
    eq(`${label}: audit`, auditCount(corr), 0);
    eq(`${label}: outbox`, outboxCount(corr), 0);
  };

  let checks = 0;

  const acceptSingle = async (v) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const { correlationId, idempotencyKey } = ids();
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256), { correlationId, idempotencyKey });
    if (r.status !== 202) throw new Error(`vector ${v.id}: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (v.readback.kind === "numeric") {
      if (numericEqual(externalId, v.readback.path, v.readback.expected) !== "t") {
        throw new Error(`vector ${v.id}: read-back not semantically exact (stored value differs)`);
      }
    } else {
      const expectedString = JSON.parse(v.raw)[v.readback.key];
      const got = dbQuery(`SELECT md5(v.original_payload->>${sq(v.readback.key)}) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id AND r.tenant_id=v.tenant_id WHERE v.tenant_id=${sq(T)} AND r.external_id=${sq(externalId)};`).trim();
      if (got !== md5Hex(expectedString)) throw new Error(`vector ${v.id}: unicode/control string read-back md5 mismatch (got '${got}')`);
    }
    // Exact accepted side effects (single append writes a command receipt).
    eq(`${v.id}: source_record`, srCount(externalId), 1);
    eq(`${v.id}: version`, versionCount(externalId), 1);
    eq(`${v.id}: rejection`, rejectionCount(externalId), 0);
    eq(`${v.id}: receipt`, receiptCount(idempotencyKey), 1);
    ge(`${v.id}: audit`, auditCount(correlationId), 1);
    ge(`${v.id}: outbox`, outboxCount(correlationId), 1);
    record(v.id);
  };
  const rejectSingle = async (v, category, detailIncludes) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const { correlationId, idempotencyKey } = ids();
    // The CORRECT checksum is always sent, so a 4xx can never be attributed to a checksum mismatch.
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256), { correlationId, idempotencyKey });
    assertRejectionCategory(v.id, r, category, detailIncludes);
    assertNoSideEffects(v.id, externalId, correlationId, idempotencyKey);
    record(v.id);
  };

  // ---- single append: every accepted file vector round-trips exactly, with exact side effects ----
  for (const v of accepted) await acceptSingle(v);
  log(`single append: ${accepted.length} accepted file vectors stored, read back exactly, side effects exact`);

  // ---- single append: rejected file vectors (checksum-valid, persistence-invalid: U+0000), zero side effects ----
  for (const v of rejected) await rejectSingle(v, "numeric-domain", "U+0000");
  log(`single append: ${rejected.length} checksum-valid-but-persistence-invalid vectors rejected (numeric-domain), zero side effects in every table`);

  // ---- both public boundaries, directly inside and outside, on both axes ----
  await acceptSingle({ ...b.intInside, readback: { kind: "numeric", path: "->>'v'", expected: b.intInside.expected } });
  await rejectSingle(b.intOutside, b.intOutside.category, b.intOutside.detailIncludes);
  await acceptSingle({ ...b.fracInside, readback: { kind: "numeric", path: "->>'v'", expected: b.fracInside.expected } });
  await rejectSingle(b.fracOutside, b.fracOutside.category, b.fracOutside.detailIncludes);
  await acceptSingle({ ...b.sigInside, readback: { kind: "numeric", path: "->>'v'", expected: b.sigInside.expected } });
  await rejectSingle(b.sigOutside, b.sigOutside.category, undefined);
  log("boundaries: integer 131072 & fraction 16383 magnitude and the 1000 digit-count token limit each accepted inside / rejected (exact category, zero side effects) outside");

  const okNumeric = accepted.find((v) => v.readback.kind === "numeric");
  const badVector = b.fracOutside; // a numeric-domain reject that still parses (so it exercises the per-record gate)

  // ---- bulk: partial acceptance. The unsupported record leaves an ALLOWED rejection row (NOT zero side
  //      effect); the supported record is stored exactly; bulk writes no command receipt and no batch. ----
  {
    const okExt = ext("bulk-ok");
    const badExt = ext("bulk-bad");
    const { correlationId, idempotencyKey } = ids();
    const rec = (externalId, payloadJson, checksum) => singleBody(sourceSystem, externalId, payloadJson, checksum);
    const body = `{"records":[${rec(okExt, okNumeric.raw, okNumeric.sha256)},${rec(badExt, badVector.raw, badVector.sha256)}],"rejections":[]}`;
    const batchBefore = batchCount();
    const r = await postRaw("/source-records/bulk", body, { correlationId, idempotencyKey });
    if (r.status !== 202) throw new Error(`bulk: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    // supported record: stored exactly, no rejection
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected) !== "t") throw new Error("bulk: supported record not stored exactly");
    eq("bulk-ok: source_record", srCount(okExt), 1);
    eq("bulk-ok: version", versionCount(okExt), 1);
    eq("bulk-ok: rejection", rejectionCount(okExt), 0);
    // unsupported record: NO version, but ONE allowed explicit rejection row (this is the permitted effect)
    eq("bulk-bad: source_record", srCount(badExt), 0);
    eq("bulk-bad: version", versionCount(badExt), 0);
    eq("bulk-bad: rejection (allowed effect)", rejectionCount(badExt), 1);
    // request-level: bulk writes no receipt and no batch; the accepted record still emits audit + outbox
    eq("bulk: receipt", receiptCount(idempotencyKey), 0);
    eq("bulk: batch delta", batchCount() - batchBefore, 0);
    ge("bulk: audit", auditCount(correlationId), 1);
    ge("bulk: outbox", outboxCount(correlationId), 1);
    record("bulk-partial");
  }
  log("bulk: supported record stored exactly (side effects exact); unsupported record -> ONE allowed rejection row, no version; no receipt, no batch");

  // ---- atomic load: all-supported exact (creates exactly one batch + receipt); mixed with one unsupported
  //      -> full rollback (zero side effects everywhere, no batch). ----
  {
    const loadRec = (externalId, payloadJson, checksum) =>
      `{"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
    const okExt = ext("load-ok");
    const okIds = ids();
    const okBody = `{"sourceSystem":${JSON.stringify(sourceSystem)},"reason":"numeric boundary: exact load","records":[${loadRec(okExt, okNumeric.raw, okNumeric.sha256)}],"rejections":[]}`;
    const batchBeforeOk = batchCount();
    const r = await postRaw("/ingestion-batches/load", okBody, okIds);
    if (r.status !== 202) throw new Error(`atomic load: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected) !== "t") throw new Error("atomic load: supported record not stored exactly");
    eq("atomic-exact: source_record", srCount(okExt), 1);
    eq("atomic-exact: version", versionCount(okExt), 1);
    eq("atomic-exact: rejection", rejectionCount(okExt), 0);
    eq("atomic-exact: receipt", receiptCount(okIds.idempotencyKey), 1);
    eq("atomic-exact: batch delta", batchCount() - batchBeforeOk, 1);
    ge("atomic-exact: audit", auditCount(okIds.correlationId), 1);
    ge("atomic-exact: outbox", outboxCount(okIds.correlationId), 1);
    record("atomic-exact-load");

    const mixOk = ext("load-mix-ok");
    const mixBad = ext("load-mix-bad");
    const mixIds = ids();
    const mixBody = `{"sourceSystem":${JSON.stringify(sourceSystem)},"reason":"numeric boundary: mixed load must roll back","records":[${loadRec(mixOk, okNumeric.raw, okNumeric.sha256)},${loadRec(mixBad, badVector.raw, badVector.sha256)}],"rejections":[]}`;
    const batchBeforeMix = batchCount();
    const rm = await postRaw("/ingestion-batches/load", mixBody, mixIds);
    assertRejectionCategory("atomic-rollback-load", rm, "numeric-domain", "numeric range");
    // full rollback: BOTH elements leave zero everywhere, and no batch/receipt/audit/outbox for this request
    assertNoSideEffects("atomic-rollback-ok-elem", mixOk, mixIds.correlationId, mixIds.idempotencyKey);
    assertNoSideEffects("atomic-rollback-bad-elem", mixBad, mixIds.correlationId, mixIds.idempotencyKey);
    eq("atomic-rollback: batch delta", batchCount() - batchBeforeMix, 0);
    record("atomic-rollback-load");
  }
  log("atomic load: exact + exactly one batch when all supported; full rollback (zero side effects, no batch) when one element is unsupported");

  // ---- corpus integrity: the executed set must EXACTLY equal the mandatory set ----
  const missing = MANDATORY_IDS.filter((id) => !executed.has(id));
  const unexpected = [...executed].filter((id) => !MANDATORY_IDS.includes(id));
  if (missing.length || unexpected.length) {
    throw new Error(`numeric corpus: executed id set != mandatory set (missing=[${missing}], unexpected=[${unexpected}])`);
  }
  return { checks: executed.size, mandatory: MANDATORY_IDS.length, vectors: vectors.length, accepted: accepted.length, rejected: rejected.length };
}
