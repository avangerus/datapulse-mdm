// Numeric-fidelity HTTP -> Jackson -> validation -> gateway -> PostgreSQL -> read-back corpus.
//
// Shared, transport-agnostic gate body: the caller injects postRaw() (real HTTP against a running app) and
// dbQuery() (psql read-back against that app's PostgreSQL), and this module drives the INDEPENDENT golden
// vectors (tools/numeric-golden-vectors.json) plus the two public numeric-domain boundaries directly
// inside/outside, on BOTH axes:
//
//   * MAGNITUDE (PostgreSQL numeric): at most 131072 integer digits and 16383 fraction digits. Reachable via
//     exponent notation in a compact token, decided by the numeric validator (kernel JsonValueDomain).
//   * SIGNIFICANT DIGITS (production Jackson maxNumberLength, default 1000): a single JSON number literal may
//     be at most 1000 characters. Decided by the parser BEFORE the numeric validator — a DIFFERENT rejection
//     category, honestly asserted as such.
//
// Independence (no self-oracle): the checksum sent for EVERY case — accepted AND rejected — is the sha256 of
// the fixed canonical string (from the vectors file, or constructed here for the boundary vectors). It is
// NEVER read from the server's response and NEVER produced by a live CanonicalJson call. Because the app
// checks JsonValueDomain BEFORE the checksum, a magnitude-negative case sent WITH its correct checksum can
// only be rejected by the numeric validator: if that validator ever regressed, the correct checksum would
// match and the value would be ACCEPTED (202) — turning the test red, not green. A wrong checksum (the old
// "0".repeat(64)) could mask exactly that regression, so it is never used.
//
// Exact categories (not "any 4xx"): each rejected case asserts its precise error category from the real
// response body — numeric-domain (ProblemDetail title "Invalid request" + a domain detail, never "checksum
// mismatch") or parser-limit (Spring's default body-not-readable error: "error":"Bad Request", no ProblemDetail
// "detail"/"type"). Both are proven distinct from a checksum mismatch.
//
// Corpus integrity (not a count): the set of file-vector IDs must EXACTLY equal EXPECTED_FILE_IDS, and the set
// of checks actually executed must EXACTLY equal MANDATORY_IDS. A missing, duplicated, renamed or unexpected
// ID turns the gate red — every accepted ID must read back, every rejected ID must show zero side effects.
//
// Consumed by tools/numeric-boundary-staging.mjs (proof against the running staging stack) and, once the
// human installs the proposed bundle (tools/proposed/), by tools/e2e-phase1.mjs — making it mandatory and
// fail-loud in local full-gate (stage 7 e2e) and the CI e2e job.

import { createHash } from "node:crypto";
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
  const sigInsideDigits = "9".repeat(1000);                    // 1000-char token == Jackson maxNumberLength
  const sigOutsideDigits = "9".repeat(1001);                   // 1001-char token, one over the parser limit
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
    // Kernel JsonValueDomain -> IllegalArgumentException -> ProblemDetail "Invalid request" with a domain detail.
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
    // Jackson StreamReadConstraints (maxNumberLength) -> HttpMessageNotReadableException -> Spring's default
    // body-not-readable error ("error":"Bad Request"); NOT a ProblemDetail, so no domain "detail"/"type".
    if (body.error !== "Bad Request" || body.detail !== undefined || body.type !== undefined) {
      throw new Error(`${id}: expected a parser-limit (body-not-readable) error, got ${JSON.stringify(body)}`);
    }
  } else {
    throw new Error(`${id}: unknown category ${category}`);
  }
}

export async function runNumericBoundaryCorpus({ root, postRaw, dbQuery, sourceSystem = "num-fact", runId, log = () => {} }) {
  const vectors = loadVectors(root);
  const accepted = vectors.filter((v) => v.accept);
  const rejected = vectors.filter((v) => !v.accept);
  const b = boundaryVectors();

  const executed = new Set();
  const record = (id) => {
    if (executed.has(id)) throw new Error(`numeric corpus: check ${id} ran twice`);
    executed.add(id);
  };

  const ext = (id) => `NUM-${runId}-${id}`;
  const singleBody = (system, externalId, payloadJson, checksum) =>
    `{"sourceSystem":${JSON.stringify(system)},"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
  const versionCount = (externalId) =>
    dbQuery(`SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)};`).trim();
  const numericEqual = (externalId, path, expected) =>
    dbQuery(`SELECT ((v.original_payload${path})::numeric = ${sq(expected)}::numeric) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)} AND r.source_system=${sq(sourceSystem)};`).trim();

  // A single accepted vector round-trips with semantic equality; a single rejected vector is rejected in its
  // exact category with zero side effects. The checksum is ALWAYS the vector's own fixed sha.
  const acceptSingle = async (v) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256));
    if (r.status !== 202) throw new Error(`vector ${v.id}: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (v.readback.kind === "numeric") {
      if (numericEqual(externalId, v.readback.path, v.readback.expected) !== "t") {
        throw new Error(`vector ${v.id}: read-back not semantically exact (stored value differs)`);
      }
    } else {
      const expectedString = JSON.parse(v.raw)[v.readback.key];
      const got = dbQuery(`SELECT md5(v.original_payload->>${sq(v.readback.key)}) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)};`).trim();
      if (got !== md5Hex(expectedString)) throw new Error(`vector ${v.id}: unicode/control string read-back md5 mismatch (got '${got}')`);
    }
    record(v.id);
  };
  const rejectSingle = async (v, category, detailIncludes) => {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    // The CORRECT checksum is always sent, so a 4xx can never be attributed to a checksum mismatch.
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256));
    assertRejectionCategory(v.id, r, category, detailIncludes);
    if (versionCount(externalId) !== "0") throw new Error(`vector ${v.id}: a rejected value left a source-record version (accepted-then-rejected leak)`);
    record(v.id);
  };

  // ---- single append: every accepted file vector round-trips exactly ----
  for (const v of accepted) await acceptSingle(v);
  log(`single append: ${accepted.length} accepted file vectors stored and read back exactly`);

  // ---- single append: rejected file vectors (checksum-valid, persistence-invalid: U+0000) ----
  for (const v of rejected) {
    // The nul-string vector's detail says "U+0000 NUL character"; assert exactly that domain category.
    await rejectSingle(v, "numeric-domain", "U+0000");
  }
  log(`single append: ${rejected.length} checksum-valid-but-persistence-invalid vectors rejected in the numeric-domain category, zero side effects`);

  // ---- both public boundaries, directly inside and outside, on both axes ----
  await acceptSingle({ ...b.intInside, readback: { kind: "numeric", path: "->>'v'", expected: b.intInside.expected } });
  await rejectSingle(b.intOutside, b.intOutside.category, b.intOutside.detailIncludes);
  await acceptSingle({ ...b.fracInside, readback: { kind: "numeric", path: "->>'v'", expected: b.fracInside.expected } });
  await rejectSingle(b.fracOutside, b.fracOutside.category, b.fracOutside.detailIncludes);
  await acceptSingle({ ...b.sigInside, readback: { kind: "numeric", path: "->>'v'", expected: b.sigInside.expected } });
  await rejectSingle(b.sigOutside, b.sigOutside.category, undefined);
  log("boundaries: integer 131072 & fraction 16383 magnitude and the 1000 significant-digit token limit each accepted inside / rejected (exact category) outside");

  const okNumeric = accepted.find((v) => v.readback.kind === "numeric");
  const badVector = b.fracOutside; // a numeric-domain reject that still parses (so it exercises the per-record gate)

  // ---- bulk: partial acceptance (explicit rejection, never a rounded record) ----
  {
    const okExt = ext("bulk-ok");
    const badExt = ext("bulk-bad");
    const rec = (externalId, payloadJson, checksum) => singleBody(sourceSystem, externalId, payloadJson, checksum);
    const body = `{"records":[${rec(okExt, okNumeric.raw, okNumeric.sha256)},${rec(badExt, badVector.raw, badVector.sha256)}],"rejections":[]}`;
    const r = await postRaw("/source-records/bulk", body);
    if (r.status !== 202) throw new Error(`bulk: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected) !== "t") throw new Error("bulk: supported record not stored exactly");
    if (versionCount(badExt) !== "0") throw new Error("bulk: unsupported record stored a version (rounded-record leak)");
    if (dbQuery(`SELECT count(*) FROM mdm_data.source_record_rejection WHERE external_id=${sq(badExt)};`).trim() === "0") {
      throw new Error("bulk: unsupported record produced no explicit rejection");
    }
    record("bulk-partial");
  }
  log("bulk: supported record stored exactly; unsupported record -> explicit rejection (no rounded record)");

  // ---- atomic load: all-supported exact; mixed with one unsupported -> full rollback ----
  {
    const loadRec = (externalId, payloadJson, checksum) =>
      `{"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
    const okExt = ext("load-ok");
    const okBody = `{"sourceSystem":${JSON.stringify(sourceSystem)},"reason":"numeric boundary: exact load","records":[${loadRec(okExt, okNumeric.raw, okNumeric.sha256)}],"rejections":[]}`;
    const r = await postRaw("/ingestion-batches/load", okBody);
    if (r.status !== 202) throw new Error(`atomic load: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected) !== "t") throw new Error("atomic load: supported record not stored exactly");
    record("atomic-exact-load");

    const mixOk = ext("load-mix-ok");
    const mixBad = ext("load-mix-bad");
    const mixBody = `{"sourceSystem":${JSON.stringify(sourceSystem)},"reason":"numeric boundary: mixed load must roll back","records":[${loadRec(mixOk, okNumeric.raw, okNumeric.sha256)},${loadRec(mixBad, badVector.raw, badVector.sha256)}],"rejections":[]}`;
    const rm = await postRaw("/ingestion-batches/load", mixBody);
    assertRejectionCategory("atomic-rollback-load", rm, "numeric-domain", "numeric range");
    if (versionCount(mixOk) !== "0" || versionCount(mixBad) !== "0") throw new Error("atomic mixed load: persisted a record (must fully roll back on one unsupported element)");
    record("atomic-rollback-load");
  }
  log("atomic load: exact when all supported; full rollback (numeric-domain reject) when one element is unsupported");

  // ---- corpus integrity: the executed set must EXACTLY equal the mandatory set ----
  const missing = MANDATORY_IDS.filter((id) => !executed.has(id));
  const unexpected = [...executed].filter((id) => !MANDATORY_IDS.includes(id));
  if (missing.length || unexpected.length) {
    throw new Error(`numeric corpus: executed id set != mandatory set (missing=[${missing}], unexpected=[${unexpected}])`);
  }
  return { checks: executed.size, mandatory: MANDATORY_IDS.length, vectors: vectors.length, accepted: accepted.length, rejected: rejected.length };
}
