// Proof runner for the numeric-fidelity boundary corpus against the RUNNING staging stack (Keycloak auth,
// real application, real PostgreSQL). This is how the corpus is exercised interactively; the same corpus
// body (tools/numeric-boundary-corpus.mjs) is wired into tools/e2e-phase1.mjs by the proposed poka-yoke
// change so it also runs, mandatory, in local full-gate and the CI e2e job.
//
//   node tools/staging.mjs up
//   node tools/numeric-boundary-staging.mjs
//
// Fail-loud: any unexpected status, missing read-back, rounded value or side effect aborts non-zero.

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ENV_FILE, parseEnvFile, stagingPsql } from "./staging.mjs";
import { runNumericBoundaryCorpus } from "./numeric-boundary-corpus.mjs";

const APP = "http://localhost:8080";
const KEYCLOAK = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const root = resolve(import.meta.dirname, "..");
const env = parseEnvFile(ENV_FILE);
if (!env.INTEGRATION_USER_PASSWORD) { console.error("numeric-boundary: staging env missing INTEGRATION_USER_PASSWORD"); process.exit(1); }

async function token(username, passwordVar) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: env[passwordVar], scope: "openid" });
  const r = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token request failed for ${username}: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function main() {
  const tok = await token("integration-user", "INTEGRATION_USER_PASSWORD");
  const tenantId = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString("utf8")).tenant_id;
  if (!tenantId) throw new Error("numeric-boundary: token carries no tenant_id claim");
  const postRaw = async (path, rawBody, { correlationId, idempotencyKey }) => {
    const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": correlationId, "Idempotency-Key": idempotencyKey, "Content-Type": "application/json" };
    const r = await fetch(`${APP}/api/v1${path}`, { method: "POST", headers, body: rawBody });
    const t = await r.text();
    return { status: r.status, body: t === "" ? null : JSON.parse(t) };
  };
  const dbQuery = (sql) => {
    const res = stagingPsql(sql);
    if (res.status !== 0) throw new Error(`staging psql failed: ${res.err || res.out}`);
    return res.out;
  };

  const result = await runNumericBoundaryCorpus({
    root, postRaw, dbQuery, tenantId, runId: randomUUID().slice(0, 8),
    log: (m) => process.stdout.write(`[numeric] ${m}\n`),
  });
  process.stdout.write(`\nNUMERIC-BOUNDARY: PASS — ${result.checks} checks over ${result.vectors} golden vectors (${result.accepted} accepted, ${result.rejected} rejected) against real HTTP -> Jackson -> PostgreSQL\n`);
}

main().catch((error) => {
  process.stderr.write(`\nNUMERIC-BOUNDARY FAILED: ${error.message}\n`);
  process.exit(1);
});
