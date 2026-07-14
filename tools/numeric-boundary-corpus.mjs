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
//     decimal point, 'e'/'E' and the exponent sign are NOT counted. This is asserted with LIVE HTTP->DB cases
//     that isolate each rule: "0." + 999 fraction digits (=1000 digit chars) is ACCEPTED and read back exactly
//     (the decimal point is not counted); "0." + 1000 fraction digits (=1001) is REJECTED by the parser (the
//     fraction digits ARE counted); <999 digits> + "e+1" (=1000 digit chars) is ACCEPTED and read back exactly
//     (the exponent sign is not counted). Decided by the PARSER, before the numeric validator — a DIFFERENT
//     rejection category, honestly asserted as such.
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
// idempotency key, AND its command_type), audit_event and outbox_event (by correlation id AND exact event
// name), and ingestion_batch (by a before/after count). Every SINGLE request — accepted or rejected — asserts a
// tenant/source-scoped ingestion_batch delta of exactly 0. An accepted single append leaves source_record=1,
// version=1, receipt=1, audit>=1, outbox>=1, rejection=0. A rejected value leaves ZERO in all of them. Bulk is
// NOT zero-side-effect and NOT receipt-free: the supported record's derived key <base>|0 carries an
// append-source-record receipt and the unsupported record's derived key <base>|reject|1 carries a
// reject-source-record receipt — exactly two, none under the base key or the failed append key <base>|1; the
// correlation carries BOTH a source-record.appended and a source-record.rejected audit event and BOTH a
// source-record.received.v1 and a source-record.rejected.v1 outbox event. The bulk receipts are TRANSACTIONALLY
// BOUND: the tenant's ingestion-command receipt count grows by EXACTLY two and the new key set equals EXACTLY
// the two derived keys, and each receipt's result_id must equal the id of the REAL created object (append ->
// the good source_record_version id; reject -> the source_record_rejection id), each resolved by its full
// business identity (tenant + source system + source entity type + external id). The delta is measured over the
// ingestion command types — everything the bulk request itself can write — because the async outbox worker
// legitimately writes OTHER receipt types (add-membership et al.) for the same tenant at poller cadence, which
// no immediate around-the-request count can deterministically include. Atomic load creates exactly one batch
// on success and rolls it (and everything else) back on any bad element.
//
// Corpus integrity (not a count): the set of file-vector IDs must EXACTLY equal EXPECTED_FILE_IDS, and the set
// of checks actually executed must EXACTLY equal MANDATORY_IDS. A missing, duplicated, renamed or unexpected
// ID turns the gate red.
//
// Runtime-proof completion (Sol constraint: presence of a call is NOT proof it ran): when the caller supplies
// a { receipt: { path, challenge, secret } }, this module — and ONLY after the executed id-set EXACTLY equals
// MANDATORY_IDS — writes a completion receipt to that path binding, under an HMAC keyed by the caller's secret,
// the protocol, the caller's fresh challenge, the sha256 digest of the WHOLE numeric-golden-vectors.json
// bytes, the exact executed ids and their count. The caller verifies that receipt (verifyNumericReceipt below)
// with its OWN secret before printing PASS, so a commented-out, if(false)-guarded or stubbed corpus call leaves
// no valid receipt and fails the caller. The receipt is written by THIS module, not fabricated by the caller
// from a returned summary.
//
// Consumed by tools/numeric-boundary-staging.mjs (proof against the running staging stack) and, once the
// human installs the proposed bundle (tools/proposed/), by tools/e2e-phase1.mjs — making it mandatory and
// fail-loud in local full-gate (stage 7 e2e) and the CI e2e job.

import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const md5Hex = (s) => createHash("md5").update(s, "utf8").digest("hex");
const sq = (v) => `'${String(v).replace(/'/gu, "''")}'`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const RECEIPT_PROTOCOL = "datapulse-numeric-corpus/1";
const VECTORS_RELATIVE = ["tools", "numeric-golden-vectors.json"];

// Java UUID.nameUUIDFromBytes(name) — RFC 4122 v3 (MD5) name-based UUID, no namespace prefix, exactly as the
// bulk ingestion controller derives per-record idempotency keys (idempotencyKey + "|" + index, etc.). Replicated
// here so the corpus can assert the exact derived command_receipt keys rather than a self-invented convention.
function javaNameUUID(name) {
  const h = createHash("md5").update(Buffer.from(name, "utf8")).digest();
  h[6] = (h[6] & 0x0f) | 0x30; // version 3
  h[8] = (h[8] & 0x3f) | 0x80; // IETF variant
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

// sha256 of the EXACT bytes of the whole golden-vectors file. Pinned independently in tools/quality-gate.mjs
// (frozen) and re-bound into every completion receipt, so a coordinated self-consistent tamper of ANY vector's
// raw/canonical/sha/readback — including the unicode-control vector — changes these bytes and turns the gate red.
export function vectorOracleDigest(root) {
  return createHash("sha256").update(readFileSync(join(root, ...VECTORS_RELATIVE))).digest("hex");
}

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
  // Digit-count rule isolation (live HTTP->DB): decimal point not counted, fraction digits counted,
  // exponent sign not counted.
  "digitcount-point-inside", "digitcount-point-outside", "digitcount-exp-inside",
  "bulk-partial", "atomic-exact-load", "atomic-rollback-load",
];

export { MANDATORY_IDS };

export function loadVectors(root) {
  const parsed = JSON.parse(readFileSync(join(root, ...VECTORS_RELATIVE), "utf8"));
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

  // Digit-count rule isolation (boundary verified empirically against the PRODUCTION HTTP path — the Jackson
  // UTF8 byte parser Spring MVC binds @RequestBody with). "Number value length" counts every DIGIT character
  // (integer part INCLUDING a leading zero, fraction, and exponent digits) and excludes the sign, the decimal
  // point, 'e'/'E' and the exponent sign. So "0." + 999 fraction digits = 1 (the "0") + 999 = 1000 (== limit) is
  // ACCEPTED and read back exactly (the point is not counted); "0." + 1000 fraction digits = 1001 is parser-
  // REJECTED (the fraction digits ARE counted); <999 digits> + "e+1" = 999 + 1 exponent digit = 1000 is ACCEPTED
  // (the exponent sign "+" is not counted) and 9..9e1 canonicalises to a 1000-digit integer. (NB: Jackson's
  // Reader-based parser used for readValue(String) does NOT count the leading zero — a UTF8-vs-Reader quirk — so
  // the wired backend test reads BYTES to reproduce this exact HTTP behaviour.)
  const pointInsideFrac = "1".repeat(999);
  const pointInsideCanonical = `{"v":0.${pointInsideFrac}}`;   // 0.<999 ones> = 1000 digits, ACCEPT, read back exactly
  const pointOutsideFrac = "1".repeat(1000);                   // 0.<1000 ones> = 1001 digits, parser REJECT
  const expInsideDigits = "9".repeat(999);
  const expInsideCanonical = `{"v":${expInsideDigits}0}`;      // <999 nines>e+1 == <999 nines>0 (1000-digit int)
  return {
    intInside: { id: "pg-int-inside", raw: `{"v":9e131071}`, canonical: intInsideCanonical, sha256: sha256Hex(intInsideCanonical), accept: true, expected: "9e131071" },
    intOutside: { id: "pg-int-outside", raw: `{"v":9e131072}`, canonical: intOutsideCanonical, sha256: sha256Hex(intOutsideCanonical), accept: false, category: "numeric-domain", detailIncludes: "numeric range" },
    fracInside: { id: "pg-frac-inside", raw: `{"v":1E-16383}`, canonical: fracInsideCanonical, sha256: sha256Hex(fracInsideCanonical), accept: true, expected: "1E-16383" },
    fracOutside: { id: "pg-frac-outside", raw: `{"v":1E-16384}`, canonical: fracOutsideCanonical, sha256: sha256Hex(fracOutsideCanonical), accept: false, category: "numeric-domain", detailIncludes: "numeric range" },
    sigInside: { id: "sig-digits-inside", raw: `{"v":${sigInsideDigits}}`, canonical: sigInsideCanonical, sha256: sha256Hex(sigInsideCanonical), accept: true, expected: sigInsideDigits },
    sigOutside: { id: "sig-digits-outside", raw: `{"v":${sigOutsideDigits}}`, canonical: sigOutsideCanonical, sha256: sha256Hex(sigOutsideCanonical), accept: false, category: "parser-limit" },
    pointInside: { id: "digitcount-point-inside", raw: `{"v":0.${pointInsideFrac}}`, canonical: pointInsideCanonical, sha256: sha256Hex(pointInsideCanonical), accept: true, expected: `0.${pointInsideFrac}` },
    pointOutside: { id: "digitcount-point-outside", raw: `{"v":0.${pointOutsideFrac}}`, canonical: `{"v":0.${pointOutsideFrac}}`, sha256: sha256Hex(`{"v":0.${pointOutsideFrac}}`), accept: false, category: "parser-limit" },
    expInside: { id: "digitcount-exp-inside", raw: `{"v":${expInsideDigits}e+1}`, canonical: expInsideCanonical, sha256: sha256Hex(expInsideCanonical), accept: true, expected: `${expInsideDigits}0` },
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

// The HMAC-signed message a completion receipt binds. Keyed by the caller's per-run secret; verified with the
// caller's own secret in verifyNumericReceipt. Order-stable so writer and verifier agree byte-for-byte.
function receiptMessage({ challenge, oracleDigest, executedIds, count }) {
  return [RECEIPT_PROTOCOL, challenge, oracleDigest, executedIds.join(","), String(count)].join("\n");
}

// Caller-side verification of a completion receipt. Returns { ok, reason }. The caller passes the SAME secret
// and challenge it handed to runNumericBoundaryCorpus, plus the root (to recompute the oracle digest). A
// missing/short/forged/stale receipt, a digest that no longer matches the on-disk vectors, an executed-id set
// that is not exactly MANDATORY_IDS, or an HMAC that does not verify under the caller's secret all return ok:false.
export function verifyNumericReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — corpus did not run to completion` };
  }
  if (receipt.protocol !== RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = vectorOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt vector-oracle digest does not match the on-disk vectors" };
  const executedIds = Array.isArray(receipt.executedIds) ? [...receipt.executedIds].sort() : [];
  const mandatory = [...MANDATORY_IDS].sort();
  if (executedIds.length !== mandatory.length || executedIds.some((id, i) => id !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-id set is not exactly MANDATORY_IDS" };
  }
  if (receipt.count !== executedIds.length) return { ok: false, reason: "receipt count does not match its executed-id set" };
  const expected = createHmac("sha256", secret)
    .update(receiptMessage({ challenge, oracleDigest, executedIds, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) {
    return { ok: false, reason: "receipt hmac missing or malformed" };
  }
  // constant-time-ish compare (length already equal)
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok" };
}

export async function runNumericBoundaryCorpus({ root, postRaw, dbQuery, tenantId, sourceSystem = "num-fact", runId, receipt, log = () => {} }) {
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
  const ENTITY_TYPE = "numeric-fact"; // the sourceEntityType every corpus request carries; also the full-business-identity key below
  const ext = (id) => `NUM-${runId}-${id}`;
  const singleBody = (system, externalId, payloadJson, checksum) =>
    `{"sourceSystem":${JSON.stringify(system)},"sourceEntityType":${JSON.stringify(ENTITY_TYPE)},"externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
  const num1 = (sql) => Number(dbQuery(sql).trim());

  // --- tenant-scoped side-effect counters ---
  const srCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record WHERE tenant_id=${sq(T)} AND external_id=${sq(externalId)};`);
  const versionCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id AND r.tenant_id=v.tenant_id WHERE v.tenant_id=${sq(T)} AND r.external_id=${sq(externalId)};`);
  const rejectionCount = (externalId) => num1(`SELECT count(*) FROM mdm_data.source_record_rejection WHERE tenant_id=${sq(T)} AND external_id=${sq(externalId)};`);
  const receiptCount = (idem) => num1(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND idempotency_key=${sq(idem)};`);
  const receiptTypeCount = (idem, commandType) => num1(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND idempotency_key=${sq(idem)} AND command_type=${sq(commandType)};`);
  // P3-I2-R10 (continuation): the bulk request path can write receipts ONLY through the two ingestion command
  // types below (append -> 'append-source-record'; per-record and explicit rejects -> 'reject-source-record').
  // The async outbox worker writes OTHER command types for the SAME tenant at poller cadence — live ground
  // truth: 'add-membership' for every accepted ingest without a published model (MatchingHandler's
  // standalone-master path; 91 such receipts / 83 numeric-fact masters observed on staging) — so an ALL-types
  // tenant count taken immediately around the bulk request is inherently racy. The transactional-binding delta
  // is therefore taken over the ingestion command types (everything the bulk transaction itself can write) and
  // additionally as an exact SET difference of idempotency keys, which is stronger than a bare count: the two
  // new receipts must be EXACTLY the two derived keys — nothing extra, nothing missing, nothing else's.
  const INGESTION_RECEIPT_TYPES = "('append-source-record','reject-source-record')";
  const ingestionReceiptCount = () => num1(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND command_type IN ${INGESTION_RECEIPT_TYPES};`);
  const ingestionReceiptKeys = () => new Set(dbQuery(`SELECT idempotency_key::text FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND command_type IN ${INGESTION_RECEIPT_TYPES};`).split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  const receiptResultId = (idem, commandType) => dbQuery(`SELECT result_id::text FROM mdm_delivery.command_receipt WHERE tenant_id=${sq(T)} AND idempotency_key=${sq(idem)} AND command_type=${sq(commandType)};`).trim();
  const auditCount = (corr) => num1(`SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)};`);
  const auditActionCount = (corr, action) => num1(`SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)} AND action=${sq(action)};`);
  const outboxCount = (corr) => num1(`SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)};`);
  const outboxTypeCount = (corr, eventType) => num1(`SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id=${sq(T)} AND correlation_id=${sq(corr)} AND event_type=${sq(eventType)};`);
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

  const acceptSingle = async (v) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const { correlationId, idempotencyKey } = ids();
    const batchBefore = batchCount();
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
    // Exact accepted side effects (single append writes ONE append-source-record command receipt; a single
    // request never opens an ingestion batch, so the tenant/source batch count must not move).
    eq(`${v.id}: source_record`, srCount(externalId), 1);
    eq(`${v.id}: version`, versionCount(externalId), 1);
    eq(`${v.id}: rejection`, rejectionCount(externalId), 0);
    eq(`${v.id}: receipt`, receiptTypeCount(idempotencyKey, "append-source-record"), 1);
    ge(`${v.id}: audit`, auditActionCount(correlationId, "source-record.appended"), 1);
    ge(`${v.id}: outbox`, outboxTypeCount(correlationId, "source-record.received.v1"), 1);
    eq(`${v.id}: batch delta`, batchCount() - batchBefore, 0);
    record(v.id);
  };
  const rejectSingle = async (v, category, detailIncludes) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const { correlationId, idempotencyKey } = ids();
    const batchBefore = batchCount();
    // The CORRECT checksum is always sent, so a 4xx can never be attributed to a checksum mismatch.
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256), { correlationId, idempotencyKey });
    assertRejectionCategory(v.id, r, category, detailIncludes);
    assertNoSideEffects(v.id, externalId, correlationId, idempotencyKey);
    eq(`${v.id}: batch delta`, batchCount() - batchBefore, 0);
    record(v.id);
  };

  // ---- single append: every accepted file vector round-trips exactly, with exact side effects ----
  for (const v of accepted) await acceptSingle(v);
  log(`single append: ${accepted.length} accepted file vectors stored, read back exactly, side effects exact (batch delta 0)`);

  // ---- single append: rejected file vectors (checksum-valid, persistence-invalid: U+0000), zero side effects ----
  for (const v of rejected) await rejectSingle(v, "numeric-domain", "U+0000");
  log(`single append: ${rejected.length} checksum-valid-but-persistence-invalid vectors rejected (numeric-domain), zero side effects in every table (batch delta 0)`);

  // ---- both public magnitude boundaries + the 1000 digit-count limit, directly inside and outside ----
  await acceptSingle({ ...b.intInside, readback: { kind: "numeric", path: "->>'v'", expected: b.intInside.expected } });
  await rejectSingle(b.intOutside, b.intOutside.category, b.intOutside.detailIncludes);
  await acceptSingle({ ...b.fracInside, readback: { kind: "numeric", path: "->>'v'", expected: b.fracInside.expected } });
  await rejectSingle(b.fracOutside, b.fracOutside.category, b.fracOutside.detailIncludes);
  await acceptSingle({ ...b.sigInside, readback: { kind: "numeric", path: "->>'v'", expected: b.sigInside.expected } });
  await rejectSingle(b.sigOutside, b.sigOutside.category, undefined);
  log("boundaries: integer 131072 & fraction 16383 magnitude and the 1000 digit-count token limit each accepted inside / rejected (exact category, zero side effects) outside");

  // ---- digit-count rule isolation (live HTTP->DB): point not counted, fraction counted, exp sign not counted ----
  await acceptSingle({ ...b.pointInside, readback: { kind: "numeric", path: "->>'v'", expected: b.pointInside.expected } });
  await rejectSingle(b.pointOutside, b.pointOutside.category, undefined);
  await acceptSingle({ ...b.expInside, readback: { kind: "numeric", path: "->>'v'", expected: b.expInside.expected } });
  log("digit-count (HTTP byte parser): 0.+999frac (1000 digits) accepted & read back exactly (point not counted, leading 0 counted); 0.+1000frac (1001) parser-rejected (fraction counted); 999+e+1 (1000 digits) accepted & read back exactly (exp sign not counted)");

  const okNumeric = accepted.find((v) => v.readback.kind === "numeric");
  const badVector = b.fracOutside; // a numeric-domain reject that still parses (so it exercises the per-record gate)

  // ---- bulk: partial acceptance. Per-record derived keys carry receipts (supported record -> append under
  //      <base>|0; unsupported record -> reject under <base>|reject|1); the base key and the failed append key
  //      <base>|1 carry NONE; the unsupported record leaves ONE allowed rejection row and no version; bulk opens
  //      no ingestion batch; the correlation carries BOTH an appended and a rejected audit + outbox event. ----
  {
    const okExt = ext("bulk-ok");
    const badExt = ext("bulk-bad");
    const { correlationId, idempotencyKey } = ids();
    const appendKey0 = javaNameUUID(`${idempotencyKey}|0`);
    const rejectKey1 = javaNameUUID(`${idempotencyKey}|reject|1`);
    const failedAppendKey1 = javaNameUUID(`${idempotencyKey}|1`);
    const rec = (externalId, payloadJson, checksum) => singleBody(sourceSystem, externalId, payloadJson, checksum);
    const body = `{"records":[${rec(okExt, okNumeric.raw, okNumeric.sha256)},${rec(badExt, badVector.raw, badVector.sha256)}],"rejections":[]}`;
    const batchBefore = batchCount();
    const receiptsBefore = ingestionReceiptCount();
    const receiptKeysBefore = ingestionReceiptKeys();
    const r = await postRaw("/source-records/bulk", body, { correlationId, idempotencyKey });
    if (r.status !== 202) throw new Error(`bulk: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    // supported record (index 0): stored exactly, no rejection
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected) !== "t") throw new Error("bulk: supported record not stored exactly");
    eq("bulk-ok: source_record", srCount(okExt), 1);
    eq("bulk-ok: version", versionCount(okExt), 1);
    eq("bulk-ok: rejection", rejectionCount(okExt), 0);
    // unsupported record (index 1): NO version, but ONE allowed explicit rejection row (the permitted effect)
    eq("bulk-bad: source_record", srCount(badExt), 0);
    eq("bulk-bad: version", versionCount(badExt), 0);
    eq("bulk-bad: rejection (allowed effect)", rejectionCount(badExt), 1);
    // exactly two receipts under the DERIVED keys, with the exact command_type; none under base or failed-append key
    eq("bulk: append receipt <base>|0", receiptTypeCount(appendKey0, "append-source-record"), 1);
    eq("bulk: reject receipt <base>|reject|1", receiptTypeCount(rejectKey1, "reject-source-record"), 1);
    eq("bulk: no receipt under base key", receiptCount(idempotencyKey), 0);
    eq("bulk: no receipt under failed append key <base>|1", receiptCount(failedAppendKey1), 0);
    // P3-I2-R10 (continuation): FULL transactional binding of the bulk receipts.
    // (a) The tenant gained EXACTLY two ingestion-command receipts, and as a SET the new keys are EXACTLY the
    //     two derived ones — a third receipt appearing in the window, or one of ours missing, fails here.
    eq("bulk: tenant receipt delta (ingestion command types)", ingestionReceiptCount() - receiptsBefore, 2);
    const newKeys = [...ingestionReceiptKeys()].filter((key) => !receiptKeysBefore.has(key)).sort();
    const expectedNewKeys = [appendKey0, rejectKey1].sort();
    if (newKeys.length !== 2 || newKeys[0] !== expectedNewKeys[0] || newKeys[1] !== expectedNewKeys[1]) {
      throw new Error(`bulk: new tenant receipt key set is not exactly the two derived keys (expected [${expectedNewKeys}], got [${newKeys}])`);
    }
    // (b) The append receipt binds to the REAL created object: its result_id must equal the id of the good
    //     source_record_version resolved by FULL business identity (tenant + source system + source entity type
    //     + external id). A receipt with the right key/type but an arbitrary result_id fails here.
    const goodVersionId = dbQuery(`SELECT v.id::text FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id AND r.tenant_id=v.tenant_id WHERE v.tenant_id=${sq(T)} AND r.source_system=${sq(sourceSystem)} AND r.source_entity_type=${sq(ENTITY_TYPE)} AND r.external_id=${sq(okExt)};`).trim();
    if (!UUID_RE.test(goodVersionId)) throw new Error(`bulk: could not resolve exactly one good source_record_version by full business identity (got '${goodVersionId}')`);
    eq("bulk: append receipt result_id binds to the created source_record_version", receiptResultId(appendKey0, "append-source-record"), goodVersionId);
    // (c) The reject receipt binds the same way to the REAL created rejection row.
    const badRejectionId = dbQuery(`SELECT id::text FROM mdm_data.source_record_rejection WHERE tenant_id=${sq(T)} AND source_system=${sq(sourceSystem)} AND source_entity_type=${sq(ENTITY_TYPE)} AND external_id=${sq(badExt)};`).trim();
    if (!UUID_RE.test(badRejectionId)) throw new Error(`bulk: could not resolve exactly one source_record_rejection by full business identity (got '${badRejectionId}')`);
    eq("bulk: reject receipt result_id binds to the created source_record_rejection", receiptResultId(rejectKey1, "reject-source-record"), badRejectionId);
    // bulk opens no ingestion batch
    eq("bulk: batch delta", batchCount() - batchBefore, 0);
    // the correlation carries BOTH an appended and a rejected event, on both audit and outbox
    ge("bulk: audit appended", auditActionCount(correlationId, "source-record.appended"), 1);
    ge("bulk: audit rejected", auditActionCount(correlationId, "source-record.rejected"), 1);
    ge("bulk: outbox received", outboxTypeCount(correlationId, "source-record.received.v1"), 1);
    ge("bulk: outbox rejected", outboxTypeCount(correlationId, "source-record.rejected.v1"), 1);
    record("bulk-partial");
  }
  log("bulk: transactional receipt binding exact (ingestion-type delta 2; new keys == {append <base>|0, reject <base>|reject|1}; result_id -> real version/rejection ids by full business identity; none for base or failed append key); one allowed rejection row, no version, no batch; appended+rejected on audit and outbox");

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
    ge("atomic-exact: audit", auditActionCount(okIds.correlationId, "source-record.appended"), 1);
    ge("atomic-exact: outbox", outboxTypeCount(okIds.correlationId, "source-record.received.v1"), 1);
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

  // ---- runtime-proof completion receipt (only reached after the exact MANDATORY_IDS run above) ----
  const executedIds = [...executed].sort();
  const oracleDigest = vectorOracleDigest(root);
  let receiptWritten = null;
  if (receipt && receipt.path && receipt.challenge && receipt.secret) {
    const hmac = createHmac("sha256", receipt.secret)
      .update(receiptMessage({ challenge: receipt.challenge, oracleDigest, executedIds, count: executedIds.length }))
      .digest("hex");
    const payload = {
      protocol: RECEIPT_PROTOCOL,
      challenge: receipt.challenge,
      oracleDigest,
      executedIds,
      count: executedIds.length,
      hmac,
    };
    writeFileSync(receipt.path, JSON.stringify(payload));
    receiptWritten = receipt.path;
    log(`completion receipt written (${executedIds.length} checks, oracle ${oracleDigest.slice(0, 12)}…) -> ${receipt.path}`);
  }

  return { checks: executed.size, mandatory: MANDATORY_IDS.length, vectors: vectors.length, accepted: accepted.length, rejected: rejected.length, oracleDigest, receiptWritten };
}
