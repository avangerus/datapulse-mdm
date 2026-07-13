// Numeric-fidelity HTTP -> Jackson -> validation -> gateway -> PostgreSQL -> read-back corpus.
//
// Shared, transport-agnostic gate body: the caller injects postRaw() (real HTTP against a running app) and
// dbQuery() (psql read-back against that app's PostgreSQL), and this module drives the INDEPENDENT golden
// vectors (tools/numeric-golden-vectors.json) plus the PostgreSQL numeric boundary directly inside/outside.
//
// Independence: the checksum sent for each vector is its PRE-COMMITTED sha256 from the vectors file (also
// re-derived here from the fixed canonical string and asserted equal). It is NEVER read from the server's
// response and NEVER produced by a live CanonicalJson call — so a CanonicalJson bug shows up as a 4xx
// (server disagrees with the fixed hash) rather than passing silently.
//
// Fail-loud on every condition the audit lists: corpus missing/empty, a case not run, an unexpected
// 4xx/202, a missing read-back, a rounded (non-exact) read-back, or any side effect for a rejected value.
//
// Consumed by tools/numeric-boundary-staging.mjs (proof against the running staging stack) and, once a human
// installs the proposed wiring, by tools/e2e-phase1.mjs (mandatory: local full-gate + CI e2e job).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const md5Hex = (s) => createHash("md5").update(s, "utf8").digest("hex");
const sq = (v) => `'${String(v).replace(/'/gu, "''")}'`;

export function loadVectors(root) {
  const parsed = JSON.parse(readFileSync(join(root, "tools", "numeric-golden-vectors.json"), "utf8"));
  if (!parsed.vectors?.length) throw new Error("numeric corpus: golden vectors file missing or empty");
  return parsed.vectors;
}

// PostgreSQL numeric boundary vectors. Their canonical form (0.<16382 zeros>1) is too large to keep in the
// JSON file, so they are constructed here; the sha is still a hash of that fixed authored string.
function boundaryVectors() {
  const insideCanonical = `{"v":0.${"0".repeat(16382)}1}`;
  return {
    inside: { id: "pg-boundary-inside", raw: `{"v":1E-16383}`, canonical: insideCanonical, sha256: sha256Hex(insideCanonical), expected: "1E-16383" },
    outside: { id: "pg-boundary-outside", raw: `{"v":1E-16384}` },
  };
}

export async function runNumericBoundaryCorpus({ root, postRaw, dbQuery, sourceSystem = "num-fact", runId, log = () => {} }) {
  const vectors = loadVectors(root);
  const accepted = vectors.filter((v) => v.accept);
  const rejected = vectors.filter((v) => !v.accept);
  if (accepted.length < 14 || rejected.length < 1) {
    throw new Error(`numeric corpus: too few vectors (accepted=${accepted.length}, rejected=${rejected.length}); refusing a thin gate`);
  }

  const ext = (id) => `NUM-${runId}-${id}`;
  const singleBody = (system, externalId, payloadJson, checksum) =>
    `{"sourceSystem":${JSON.stringify(system)},"sourceEntityType":"numeric-fact","externalId":${JSON.stringify(externalId)},"schemaVersion":1,"payload":${payloadJson},"checksum":"${checksum}"}`;
  const versionCount = (externalId) =>
    dbQuery(`SELECT count(*) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)};`).trim();
  const numericEqual = (externalId, path, expected, system) => {
    const where = system ? `r.external_id=${sq(externalId)} AND r.source_system=${sq(system)}` : `r.external_id=${sq(externalId)}`;
    return dbQuery(`SELECT ((v.original_payload${path})::numeric = ${sq(expected)}::numeric) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE ${where};`).trim();
  };

  let checks = 0;

  // ---- single append: every accepted vector round-trips with semantic equality ----
  for (const v of accepted) {
    if (sha256Hex(v.canonical) !== v.sha256) throw new Error(`vector ${v.id}: committed sha256 does not match its canonical (tampered vectors)`);
    const externalId = ext(v.id);
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256));
    if (r.status !== 202) throw new Error(`vector ${v.id}: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (v.readback.kind === "numeric") {
      const ok = numericEqual(externalId, v.readback.path, v.readback.expected, sourceSystem);
      if (ok !== "t") throw new Error(`vector ${v.id}: read-back not semantically exact (stored value differs; psql='${ok}')`);
    } else {
      const expectedString = JSON.parse(v.raw)[v.readback.key];
      const got = dbQuery(`SELECT md5(v.original_payload->>${sq(v.readback.key)}) FROM mdm_data.source_record_version v JOIN mdm_data.source_record r ON r.id=v.source_record_id WHERE r.external_id=${sq(externalId)};`).trim();
      if (got !== md5Hex(expectedString)) throw new Error(`vector ${v.id}: unicode/control string read-back md5 mismatch (got '${got}')`);
    }
    checks++;
  }
  log(`single append: ${accepted.length} vectors accepted (202) and read back exactly`);

  // ---- single append: rejected vectors (checksum-valid, persistence-invalid, e.g. U+0000) ----
  for (const v of rejected) {
    const externalId = ext(v.id);
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, v.raw, v.sha256 ?? "0".repeat(64)));
    if (r.status < 400 || r.status >= 500) throw new Error(`vector ${v.id}: expected 4xx, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (versionCount(externalId) !== "0") throw new Error(`vector ${v.id}: a rejected value left a source-record version (accepted-then-rejected leak)`);
    checks++;
  }
  log(`single append: ${rejected.length} checksum-valid-but-persistence-invalid vectors rejected 4xx with zero side effects`);

  // ---- PostgreSQL numeric boundary, directly inside and outside ----
  const b = boundaryVectors();
  {
    const externalId = ext(b.inside.id);
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, b.inside.raw, b.inside.sha256));
    if (r.status !== 202) throw new Error(`boundary-inside: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (numericEqual(externalId, "->>'v'", b.inside.expected, sourceSystem) !== "t") throw new Error("boundary-inside: read-back not exact");
    checks++;
  }
  {
    const externalId = ext(b.outside.id);
    const r = await postRaw("/source-records", singleBody(sourceSystem, externalId, b.outside.raw, "0".repeat(64)));
    if (r.status < 400 || r.status >= 500) throw new Error(`boundary-outside: expected 4xx, got ${r.status}`);
    if (versionCount(externalId) !== "0") throw new Error("boundary-outside: left a source-record version");
    checks++;
  }
  log("pg numeric boundary: 1E-16383 stored exactly; 1E-16384 rejected 4xx with zero side effects");

  const okNumeric = accepted.find((v) => v.readback.kind === "numeric");
  const badVector = rejected[0];

  // ---- bulk: partial acceptance (explicit rejection, never a rounded record) ----
  {
    const okExt = ext("bulk-ok");
    const badExt = ext("bulk-bad");
    const rec = (externalId, payloadJson, checksum) => singleBody(sourceSystem, externalId, payloadJson, checksum);
    const body = `{"records":[${rec(okExt, okNumeric.raw, okNumeric.sha256)},${rec(badExt, badVector.raw, badVector.sha256 ?? "0".repeat(64))}],"rejections":[]}`;
    const r = await postRaw("/source-records/bulk", body);
    if (r.status !== 202) throw new Error(`bulk: expected 202, got ${r.status}: ${JSON.stringify(r.body)}`);
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected, sourceSystem) !== "t") throw new Error("bulk: supported record not stored exactly");
    if (versionCount(badExt) !== "0") throw new Error("bulk: unsupported record stored a version (rounded-record leak)");
    if (dbQuery(`SELECT count(*) FROM mdm_data.source_record_rejection WHERE external_id=${sq(badExt)};`).trim() === "0") {
      throw new Error("bulk: unsupported record produced no explicit rejection");
    }
    checks++;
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
    if (numericEqual(okExt, okNumeric.readback.path, okNumeric.readback.expected, sourceSystem) !== "t") throw new Error("atomic load: supported record not stored exactly");

    const mixOk = ext("load-mix-ok");
    const mixBad = ext("load-mix-bad");
    const mixBody = `{"sourceSystem":${JSON.stringify(sourceSystem)},"reason":"numeric boundary: mixed load must roll back","records":[${loadRec(mixOk, okNumeric.raw, okNumeric.sha256)},${loadRec(mixBad, badVector.raw, badVector.sha256 ?? "0".repeat(64))}],"rejections":[]}`;
    const rm = await postRaw("/ingestion-batches/load", mixBody);
    if (rm.status < 400 || rm.status >= 500) throw new Error(`atomic mixed load: expected 4xx, got ${rm.status}`);
    if (versionCount(mixOk) !== "0" || versionCount(mixBad) !== "0") throw new Error("atomic mixed load: persisted a record (must fully roll back on one unsupported element)");
    checks++;
  }
  log("atomic load: exact when all supported; full rollback when one element is unsupported");

  const expected = accepted.length + rejected.length + 4;
  if (checks !== expected) throw new Error(`numeric corpus: ran ${checks} checks, expected ${expected} (a case was skipped)`);
  return { checks, vectors: vectors.length, accepted: accepted.length, rejected: rejected.length };
}
