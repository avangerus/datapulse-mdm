// P2-I5 (macro outcome B, second half) — saturation and dependency-failure certification.
//
// Each fault must produce a DISTINGUISHABLE, fail-safe outcome — not a generic 500, not a silent
// success — must be visible in the operational signals, must raise a REAL alert through the real
// notification path, and must converge after recovery without anyone repairing data by hand.
//
// The run also closes a named P2-I4 residual: a torn database connection at pool-borrow time must
// not be reported as an ordinary business rejection (422); it has to be a service-unavailable
// answer an operator can act on.
//
// Everything is scoped to the disposable certification project. The observability overlay is a pure
// addition, so bringing it up in front of an already-populated corpus never recreates the product
// containers or touches the corpus.
//
// Usage: node tools/nfr-chaos.mjs
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PROJECT, ROOT, RESOURCE_BUDGETS } from "./nfr/profile.mjs";
import {
  IDENTITIES, WITH_OPS_FILES, actuator, api, clientToken, compose, loadEnv, metricSum, opsEnvDefaults,
  passwordToken, poll, psql, psqlScript, psqlValue, scrapeMetrics, serviceContainerName, sleep,
} from "./nfr/stack.mjs";
import { checksumOf } from "./nfr/fixture-model.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const env = loadEnv();
const PROM_PORT = Number(process.env.NFR_PROMETHEUS_PORT ?? 29090);
const SINK_PORT = Number(process.env.NFR_ALERT_SINK_PORT ?? 29099);
const WEBHOOK_FILE = join(homedir(), ".datapulse", "nfr-alert-webhook-url");
const TEXTFILE_DIR = join(homedir(), ".datapulse", "nfr-ops-textfile");

const scenarios = [];
const findings = [];
const notifications = [];
let openSink = null;

function log(message) { process.stdout.write(`[chaos] ${message}\n`); }
function record(scenario, name, passed, observed) {
  scenario.checks.push({ name, passed, observed });
  process.stdout.write(`    ${passed ? "[OK]  " : "[FAIL]"} ${name} — ${observed}\n`);
  if (!passed) findings.push({ severity: "high", scenario: scenario.name, check: name, detail: observed });
}

function opsEnv(extra = {}) {
  return opsEnvDefaults({
    NFR_PROMETHEUS_PORT: String(PROM_PORT),
    NFR_ALERTMANAGER_PORT: String(process.env.NFR_ALERTMANAGER_PORT ?? 29093),
    NFR_GRAFANA_PORT: String(process.env.NFR_GRAFANA_PORT ?? 23000),
    DATAPULSE_ALERT_WEBHOOK_URL_FILE: WEBHOOK_FILE,
    DATAPULSE_OPS_TEXTFILE_DIR: TEXTFILE_DIR,
    ...extra,
  });
}

// Throws rather than returning [] when Prometheus cannot be reached: an unreachable alerting stack
// must never be indistinguishable from "no alert is firing", which would make every clear-check
// pass during an outage of the very system under test.
async function promAlerts() {
  const res = await fetch(`http://localhost:${PROM_PORT}/api/v1/alerts`);
  if (!res.ok) throw new Error(`prometheus /api/v1/alerts -> ${res.status}`);
  const json = await res.json();
  return json.data?.alerts ?? [];
}

async function waitAlert(alertName, state, timeoutMs) {
  return poll(`alert ${alertName} -> ${state}`, async () => {
    const alerts = await promAlerts();
    const found = alerts.filter((a) => a.labels?.alertname === alertName);
    if (state === "firing") return found.some((a) => a.state === "firing") ? found : null;
    return found.length === 0 || found.every((a) => a.state !== "firing") ? true : null;
  }, { timeoutMs, intervalMs: 5000 });
}

function invariantsClean() {
  const r = psqlScript(join(ROOT, "database", "verify-invariants.sql"), { env });
  return { ok: r.status === 0, detail: (r.err || r.out).slice(-400) };
}

function dependencyMetric(name) {
  const metrics = scrapeMetrics({ env });
  return metrics.get(`datapulse_dependency_up{dependency="${name}"}`) ?? null;
}

// Operational gauges are refreshed on a cadence (dependency probe every 10s, ops refresh every 15s),
// so a single sample taken right after injecting a fault measures the REFRESH INTERVAL, not the
// product. These helpers wait for the expected value and report how long detection actually took —
// a number worth having — and only fail if it never arrives.
async function awaitMetric(key, expected, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = scrapeMetrics({ env }).get(key);
    if (value === expected) return { reached: true, seconds: Math.round((Date.now() - startedAt) / 1000), value };
    await sleep(3000);
  }
  return { reached: false, seconds: Math.round((Date.now() - startedAt) / 1000), value: scrapeMetrics({ env }).get(key) };
}

function backlog() {
  return Number(psqlValue("SELECT coalesce(sum(backlog_count),0) FROM mdm_api.ops_pipeline_backlog()", { env }));
}

async function waitBacklogZero(maxSeconds) {
  const startedAt = Date.now();
  let stable = 0;
  while ((Date.now() - startedAt) / 1000 < maxSeconds) {
    if (backlog() === 0) { stable += 1; if (stable >= 3) return Math.round((Date.now() - startedAt) / 1000); }
    else stable = 0;
    await sleep(3000);
  }
  return -1;
}

// The PUBLISHED model is the authority for what a poison record has to look like. Deriving the
// blocking attribute, the cluster limit and the attribute set from it — instead of hardcoding one
// archetype's payload — is what keeps the injection real for whatever corpus shape is in front of
// the probe. Read through psql because that is already this suite's independent oracle.
function publishedModel(entityType) {
  const raw = psqlValue(
    "SELECT definition::text FROM mdm_control.model_version"
    + ` WHERE status='published' AND definition->>'entityType' = '${entityType}'`
    + " ORDER BY version DESC LIMIT 1", { env });
  return raw ? JSON.parse(raw) : null;
}

function sampleValue(attribute) {
  switch (attribute.type) {
    case "integer": return 1;
    case "number": return 1.5;
    case "boolean": return true;
    case "date": return "2026-01-01";
    default: return "Значение";
  }
}

// A record that is VALID for the model (so it passes ingestion and the quality rules) and shares
// ONE blocking key with its siblings, so matching groups them into a single cluster and the
// model's own maxClusterSize guard refuses everything past the limit — deterministically, for ever.
// Only the title, the blocking attribute and the required attributes are emitted: leaving the
// conflict attribute absent keeps every pair a clean auto-match instead of a review case.
function poisonRecord(model, entityType, sharedKey, title, externalId) {
  const blocking = model.matching.blockingKeys[0][0];
  const titleAttr = model.presentation.titleAttribute;
  const payload = {};
  for (const attribute of model.attributes) {
    if (attribute.required) payload[attribute.name] = sampleValue(attribute);
  }
  payload[titleAttr] = title;
  payload[blocking] = sharedKey;
  return {
    sourceEntityType: entityType,
    // The run key is carried in the EXTERNAL ID, not only in the payload. mdm_data.source_record
    // holds external_id directly, while the payload lives one table further down in
    // source_record_version — so scoping a probe query to "the records this run created" is a
    // predicate on the record itself instead of a join through its version history.
    externalId: externalId ?? `${sharedKey}-${randomUUID().slice(0, 8)}`,
    schemaVersion: 1,
    payload,
    checksum: checksumOf(payload),
  };
}

// ---------------------------------------------------------------------------------------------
async function main() {
  mkdirSync(TEXTFILE_DIR, { recursive: true });
  writeFileSync(WEBHOOK_FILE, `http://host.docker.internal:${SINK_PORT}/alerts\n`, "utf8");

  // Tracked at module scope so an aborted run always releases the port: a listening server keeps
  // the process alive, so a crash between "sink up" and "sink close" would leave the port held and
  // every later run would die on EADDRINUSE instead of on its real problem.
  const sink = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        for (const alert of payload.alerts ?? []) {
          notifications.push({ at: new Date().toISOString(), status: alert.status, alertname: alert.labels?.alertname, severity: alert.labels?.severity });
        }
      } catch { /* a malformed notification is itself recorded by its absence */ }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => sink.listen(SINK_PORT, "0.0.0.0", resolve));
  openSink = sink;
  log(`webhook sink слушает :${SINK_PORT}`);

  log("поднимаю observability-оверлей (чистая добавка, продуктовые контейнеры не пересоздаются)");
  const up = compose(env, ["up", "-d", "--wait", "--wait-timeout", "180", "prometheus", "alertmanager", "grafana", "node-exporter"], {
    files: WITH_OPS_FILES, extraEnv: opsEnv(), capture: true,
  });
  if (up.status !== 0) throw new Error(`ops overlay up failed: ${(up.stderr ?? "").slice(-600)}`);
  await poll("prometheus scraping the application", async () => {
    const res = await fetch(`http://localhost:${PROM_PORT}/api/v1/query?query=up%7Bjob%3D%22datapulse-app%22%7D`).catch(() => null);
    if (!res?.ok) return null;
    const json = await res.json();
    return (json.data?.result ?? []).some((s) => s.value?.[1] === "1") ? true : null;
  }, { timeoutMs: 180_000, intervalMs: 3000 });
  log("prometheus видит приложение");

  const tokens = {
    ingest: await passwordToken("ingest-user", "INGEST_USER_PASSWORD", env),
    reviewer: await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env),
    // The platform-operator contour (mdm:configure), deliberately a DIFFERENT identity from the
    // steward: quarantine triage and redrive are administrative operation of the platform, not
    // daily stewardship, and the scenarios below assert that the steward token cannot do it.
    operator: await passwordToken("integration-user", "INTEGRATION_USER_PASSWORD", env),
  };
  // Carries what scenario 6 injected into scenarios 7-9, so the redrive scenario fixes the very
  // cause that scenario 6 created rather than inventing its own.
  let poison = null;
  const targetType = psqlValue("SELECT entity_type FROM mdm_data.master_entity GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", { env });
  if (!targetType) throw new Error("в базе нет мастер-записей — сначала соберите корпус");

  const baseline = invariantsClean();
  log(`базовые инварианты: ${baseline.ok ? "чисто" : "НАРУШЕНЫ"}`);

  // ============================================================================================
  // 1. Pool saturation
  // ============================================================================================
  {
    const scenario = { name: "db-pool-saturation", checks: [] };
    scenarios.push(scenario);
    log("сценарий: насыщение пула соединений");
    const before = metricSum(scrapeMetrics({ env }), "datapulse_db_pool_exhausted_total");
    const burst = await Promise.all(Array.from({ length: 240 }, () =>
      api("GET", `/entities/${targetType}?pageSize=200&q=1`, tokens.reviewer).catch(() => ({ status: 0 }))));
    const statuses = burst.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {});
    await sleep(20_000);
    const after = metricSum(scrapeMetrics({ env }), "datapulse_db_pool_exhausted_total");

    const unexpected5xx = Object.entries(statuses).filter(([code]) => Number(code) >= 500 && Number(code) !== 503)
      .reduce((sum, [, n]) => sum + n, 0);
    record(scenario, "saturation-answers-are-503-or-ok", unexpected5xx === 0, `распределение статусов ${JSON.stringify(statuses)}`);
    // Lower bound: the burst must ACTUALLY saturate. Without it the scenario would pass on a stack
    // that was never pushed hard enough to exhaust anything, proving nothing about saturation.
    record(scenario, "saturation-actually-happened", (statuses["503"] ?? 0) > 0 && after > before,
      `503 в ответах: ${statuses["503"] ?? 0}, счётчик исчерпаний ${before} -> ${after}`);
    record(scenario, "exhaustion-counter-is-truthful",
      (statuses["503"] ?? 0) === 0 ? after === before : after > before,
      `счётчик исчерпаний ${before} -> ${after}, 503 в ответах: ${statuses["503"] ?? 0}`);
    const recovery = await api("GET", `/entities/${targetType}?pageSize=10`, tokens.reviewer);
    record(scenario, "recovers-immediately", recovery.status === 200, `status=${recovery.status}`);
    scenario.statuses = statuses;
    scenario.exhaustedBefore = before;
    scenario.exhaustedAfter = after;
  }

  // ============================================================================================
  // 2. Database outage — the named P2-I4 residual lives here
  // ============================================================================================
  {
    const scenario = { name: "database-outage", checks: [] };
    scenarios.push(scenario);
    log("сценарий: полная недоступность БД");
    compose(env, ["stop", "database"], { capture: true });
    await sleep(8000);

    const payload = { legalName: "Во время аварии", registryCode: `OUTAGE-${randomUUID().slice(0, 8)}`, region: "Москва" };
    const write = await api("POST", "/source-records", tokens.ingest, {
      body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `outage-${randomUUID()}`, schemaVersion: 1, payload, checksum: checksumOf(payload) },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    }).catch(() => ({ status: 0, text: "transport error" }));
    const read = await api("GET", `/entities/${targetType}?pageSize=5`, tokens.reviewer).catch(() => ({ status: 0 }));

    // The residual: a torn/unavailable database must NOT surface as a business rejection.
    record(scenario, "write-is-service-unavailable-not-422", write.status === 503,
      `status=${write.status}${write.status === 422 ? " — воспроизведён residual P2-I4 №3 (маскировка под 422)" : ""}`);
    // Strict, like the write probe: accepting a transport error (status 0) here would let a crashed
    // application pass a check about how the application answers.
    record(scenario, "read-is-service-unavailable-not-422", read.status === 503, `status=${read.status}`);

    // The in-container wget writes no body for a non-2xx response, so readiness DOWN is detected by
    // the probe FAILING while liveness still succeeds — which is exactly the operational contract:
    // degraded, not restart-looping.
    const readiness = actuator("/health/readiness", { env });
    const liveness = actuator("/health/liveness", { env });
    record(scenario, "readiness-down-liveness-up",
      readiness.status !== 200 && liveness.status === 200 && /UP/.test(liveness.text),
      `readiness=${readiness.status} liveness=${liveness.status} ${liveness.text.slice(0, 40)}`);
    const dbDetect = await awaitMetric('datapulse_dependency_up{dependency="database"}', 0, 120_000);
    record(scenario, "dependency-metric-zero", dbDetect.reached,
      dbDetect.reached ? `обнаружено за ${dbDetect.seconds}s` : `за ${dbDetect.seconds}s значение осталось ${dbDetect.value}`);

    let fired = false;
    try { await waitAlert("DataPulseDatabaseDown", "firing", 240_000); fired = true; } catch { fired = false; }
    record(scenario, "alert-fires", fired, fired ? "DataPulseDatabaseDown FIRING" : "алерт не зажёгся за 240s");

    compose(env, ["start", "database"], { capture: true });
    await poll("database healthy again", async () => (dependencyMetric("database") === 1 ? true : null), { timeoutMs: 240_000, intervalMs: 5000 });
    let cleared = false;
    try { await waitAlert("DataPulseDatabaseDown", "resolved", 300_000); cleared = true; } catch { cleared = false; }
    record(scenario, "alert-clears", cleared, cleared ? "DataPulseDatabaseDown RESOLVED" : "алерт не погас за 300s");

    // A pool that lost its connections to the outage must REFILL, not shrink. Without this the
    // application answers requests again (the runtime pool is exercised constantly and heals by
    // luck) while the worker pool — used a few times a minute — stays empty and the pipeline is
    // dead until someone restarts the container.
    const poolsHealed = await poll("connection pools back to capacity", async () => {
      // Vacant slots are refilled on the NEXT borrow, so the pools have to be USED to heal. Traffic
      // is driven here deliberately: waiting passively would measure how idle the stack is, and an
      // idle runtime pool would look unhealed long after it had recovered.
      await api("GET", `/entities/${targetType}?pageSize=5`, tokens.reviewer).catch(() => null);
      const metrics = scrapeMetrics({ env });
      const runtime = metrics.get('datapulse_db_pool_available{pool="runtime"}');
      const worker = metrics.get('datapulse_db_pool_available{pool="worker"}');
      const runtimeCapacity = metrics.get('datapulse_db_pool_capacity{pool="runtime"}');
      const workerCapacity = metrics.get('datapulse_db_pool_capacity{pool="worker"}');
      return runtime >= runtimeCapacity && worker >= workerCapacity ? { runtime, worker, runtimeCapacity, workerCapacity } : null;
    }, { timeoutMs: 180_000, intervalMs: 5000 }).catch(() => null);
    record(scenario, "pools-heal-not-shrink", poolsHealed !== null,
      poolsHealed ? `runtime ${poolsHealed.runtime}/${poolsHealed.runtimeCapacity}, worker ${poolsHealed.worker}/${poolsHealed.workerCapacity}` : "пулы не восстановили ёмкость за 180s");

    const drain = await waitBacklogZero(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
    record(scenario, "converges-after-recovery", drain >= 0, drain >= 0 ? `backlog сошёлся за ${drain}s` : "backlog не сошёлся");
    const inv = invariantsClean();
    record(scenario, "invariants-intact", inv.ok, inv.ok ? "verify-invariants чист" : inv.detail);
  }

  // ============================================================================================
  // 3. Network partition — a connection torn mid-flight, not a clean shutdown
  // ============================================================================================
  {
    const scenario = { name: "database-network-partition", checks: [] };
    scenarios.push(scenario);
    log("сценарий: сетевой разрыв между приложением и БД");
    const dbContainer = serviceContainerName("database");
    const network = `${PROJECT}_backend`;
    const disconnect = spawnSync("docker", ["network", "disconnect", "-f", network, dbContainer], { encoding: "utf8" });
    record(scenario, "partition-injected", disconnect.status === 0, `docker network disconnect -> ${disconnect.status} ${(disconnect.stderr ?? "").slice(0, 100)}`);
    await sleep(5000);

    const payload = { legalName: "Разрыв сети", registryCode: `PART-${randomUUID().slice(0, 8)}`, region: "Москва" };
    const write = await api("POST", "/source-records", tokens.ingest, {
      body: { sourceSystem: "crm", sourceEntityType: targetType, externalId: `partition-${randomUUID()}`, schemaVersion: 1, payload, checksum: checksumOf(payload) },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    }).catch(() => ({ status: 0, text: "transport error" }));
    record(scenario, "torn-connection-not-422", write.status !== 422,
      `status=${write.status}${write.status === 422 ? " — оборванное соединение замаскировано под бизнес-отказ" : ""}`);
    record(scenario, "torn-connection-is-503", write.status === 503, `status=${write.status}`);

    // Reconnecting without --alias would leave the container reachable by IP only: compose's
    // service-name DNS alias is not restored automatically, and the application resolves the
    // database by service name. Without it the "recovery" would never happen and the scenario would
    // report a permanent outage that the injection never actually caused.
    spawnSync("docker", ["network", "connect", "--alias", "database", network, dbContainer], { encoding: "utf8" });
    await poll("database reachable again", async () => (dependencyMetric("database") === 1 ? true : null), { timeoutMs: 240_000, intervalMs: 5000 });
    const recovery = await api("GET", `/entities/${targetType}?pageSize=5`, tokens.reviewer);
    record(scenario, "recovers-after-reconnect", recovery.status === 200, `status=${recovery.status}`);
    const inv = invariantsClean();
    record(scenario, "invariants-intact", inv.ok, inv.ok ? "verify-invariants чист" : inv.detail);
  }

  // ============================================================================================
  // 4. Identity provider outage
  // ============================================================================================
  {
    const scenario = { name: "keycloak-outage", checks: [] };
    scenarios.push(scenario);
    log("сценарий: недоступность провайдера идентичности");
    compose(env, ["stop", "keycloak"], { capture: true });
    await sleep(8000);

    let tokenFailed = false;
    try { await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env); } catch { tokenFailed = true; }
    record(scenario, "new-token-impossible", tokenFailed, tokenFailed ? "выдача токена недоступна" : "токен выдан при выключенном IdP");

    const withCached = await api("GET", `/entities/${targetType}?pageSize=5`, tokens.reviewer).catch(() => ({ status: 0 }));
    record(scenario, "existing-token-still-honoured-or-503", [200, 503].includes(withCached.status), `status=${withCached.status}`);
    const kcDetect = await awaitMetric('datapulse_dependency_up{dependency="keycloak"}', 0, 120_000);
    record(scenario, "dependency-metric-zero", kcDetect.reached,
      kcDetect.reached ? `обнаружено за ${kcDetect.seconds}s` : `за ${kcDetect.seconds}s значение осталось ${kcDetect.value}`);

    let fired = false;
    try { await waitAlert("DataPulseKeycloakDown", "firing", 240_000); fired = true; } catch { fired = false; }
    record(scenario, "alert-fires", fired, fired ? "DataPulseKeycloakDown FIRING" : "алерт не зажёгся за 240s");

    compose(env, ["start", "keycloak"], { capture: true });
    await poll("keycloak healthy again", async () => (dependencyMetric("keycloak") === 1 ? true : null), { timeoutMs: 300_000, intervalMs: 5000 });
    let cleared = false;
    try { await waitAlert("DataPulseKeycloakDown", "resolved", 300_000); cleared = true; } catch { cleared = false; }
    record(scenario, "alert-clears", cleared, cleared ? "DataPulseKeycloakDown RESOLVED" : "алерт не погас за 300s");

    const fresh = await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env);
    record(scenario, "token-issuance-recovers", Boolean(fresh), "новый токен получен после восстановления");
  }

  // ============================================================================================
  // 5. Worker stalled — backlog must grow, be visible, and converge without data repair
  // ============================================================================================
  {
    const scenario = { name: "worker-failing", checks: [] };
    scenarios.push(scenario);
    log("сценарий: воркер работает, но его тики устойчиво падают");

    // Disabling the pipeline by CONFIGURATION is, by design, an operator decision and reported as
    // healthy ("disabled") — asserting otherwise would call a documented product decision a defect.
    // The fault an operator must actually be paged for is a worker that is SUPPOSED to be running
    // and cannot do its job. That is injected by revoking the worker role's execute privilege on
    // the worker-only claim entrypoint: ticks keep being attempted and keep failing, which is
    // exactly the "ticks-failing" state the health indicator exists to detect. Reversible with a
    // GRANT. V0042 moved the live pool to the token-fenced entrypoint; revoking the legacy wrapper
    // would leave the application healthy and make this scenario test nothing.
    scenario.note = "отключение конвейера конфигурацией (PIPELINE_ENABLED=false) продукт намеренно "
      + "считает решением оператора (health «disabled», UP), а не отказом; поэтому инъекция здесь "
      + "иная — воркер остаётся включённым и теряет право выполнять свою работу";

    const revoke = psql("REVOKE EXECUTE ON FUNCTION mdm_api.claim_pipeline_events_with_token(text, text[], integer) FROM app_worker;", { env, allowFail: true });
    record(scenario, "fault-injected", revoke.status === 0, `REVOKE -> ${revoke.status} ${revoke.err.slice(0, 80)}`);
    await sleep(5000);

    const backlogBefore = backlog();
    const records = Array.from({ length: 50 }, (_, i) => {
      const payload = { legalName: `Без воркера ${i}`, registryCode: `STALL-${randomUUID().slice(0, 6)}-${i}`, region: "Москва" };
      return { sourceEntityType: targetType, externalId: `stall-${randomUUID()}`, schemaVersion: 1, payload, checksum: checksumOf(payload) };
    });
    const load = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records, rejections: [], reason: "P2-I5: нагрузка при падающем воркере" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "ingestion-still-accepted", load.status === 202, `status=${load.status}`);
    await sleep(15_000);
    const backlogAfter = backlog();
    record(scenario, "backlog-grows-visibly", backlogAfter > backlogBefore, `backlog ${backlogBefore} -> ${backlogAfter}`);

    // Staleness threshold is max(floor, multiplier x poll interval) and the gauge refreshes on the
    // ops cadence, so detection legitimately takes tens of seconds; the wait measures it instead of
    // asserting a single early sample.
    const workerDetect = await awaitMetric("datapulse_worker_healthy", 0, 180_000);
    record(scenario, "worker-reported-unhealthy", workerDetect.reached,
      workerDetect.reached ? `обнаружено за ${workerDetect.seconds}s` : `за ${workerDetect.seconds}s значение осталось ${workerDetect.value}`);
    let fired = false;
    try { await waitAlert("DataPulseWorkerUnhealthy", "firing", 240_000); fired = true; } catch { fired = false; }
    record(scenario, "alert-fires", fired, fired ? "DataPulseWorkerUnhealthy FIRING" : "алерт не зажёгся за 180s");

    const restore = psql("GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events_with_token(text, text[], integer) TO app_worker;", { env, allowFail: true });
    record(scenario, "worker-restored", restore.status === 0, `GRANT -> ${restore.status} ${restore.err.slice(0, 80)}`);
    const drain = await waitBacklogZero(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
    record(scenario, "converges-without-manual-repair", drain >= 0, drain >= 0 ? `backlog сошёлся за ${drain}s` : "backlog не сошёлся");
    let cleared = false;
    try { await waitAlert("DataPulseWorkerUnhealthy", "resolved", 300_000); cleared = true; } catch { cleared = false; }
    record(scenario, "alert-clears", cleared, cleared ? "DataPulseWorkerUnhealthy RESOLVED" : "алерт не погас за 300s");

    // Counting receipts against distinct keys would be a tautology: that pair is the table's
    // PRIMARY KEY. What a recovered worker must not do is produce a duplicate BUSINESS result —
    // a second source record for one business identity, or a second row of one golden version.
    const duplicateIdentities = Number(psqlValue(
      "SELECT count(*) FROM (SELECT tenant_id, source_system, source_entity_type, external_id FROM mdm_data.source_record "
      + "GROUP BY 1,2,3,4 HAVING count(*) > 1) d", { env }));
    const duplicateGolden = Number(psqlValue(
      "SELECT count(*) FROM (SELECT tenant_id, master_entity_id, version FROM mdm_data.golden_record_version "
      + "GROUP BY 1,2,3 HAVING count(*) > 1) d", { env }));
    record(scenario, "no-duplicate-business-result", duplicateIdentities === 0 && duplicateGolden === 0,
      `дублей бизнес-идентичности: ${duplicateIdentities}, дублей версий golden: ${duplicateGolden}`);
    const inv = invariantsClean();
    record(scenario, "invariants-intact", inv.ok, inv.ok ? "verify-invariants чист" : inv.detail);
  }

  // ============================================================================================
  // 6. Poison event: a handler failure that is DETERMINISTIC (the same event will fail identically
  // for ever) must not be re-claimed indefinitely. This is not a hypothetical: a load run manufactured
  // records whose blocking key exceeded the model's cluster guard, and the matching consumer then
  // retried those events every tick without progress — backlog frozen, no dead-letter, no alert for
  // that consumer, and only manual data repair able to clear it.
  //
  // The injection is DERIVED from the published model, never hardcoded. The previous version of
  // this scenario shipped a fixed legalName/registryCode/region payload, which only trips the guard
  // while every "large" fixture type happens to land on the counterparty archetype. With
  // NFR_FIXTURE_LARGE_TYPES=5 one of them becomes the `position` archetype, the blocking attribute
  // is absent from the payload, no candidate is ever collected, the guard never fires — and the old
  // assertions both went green having injected NOTHING at all.
  // ============================================================================================
  {
    const scenario = { name: "poison-event-quarantine", checks: [] };
    scenarios.push(scenario);
    log("сценарий: событие, отказ по которому детерминирован");

    const model = publishedModel(targetType);
    const clusterMax = Number(model?.matching?.maxClusterSize);
    const blockingAttr = model?.matching?.blockingKeys?.[0]?.[0];
    const titleAttr = model?.presentation?.titleAttribute;
    record(scenario, "model-drives-the-injection",
      Number.isFinite(clusterMax) && clusterMax >= 2 && !!blockingAttr && !!titleAttr,
      `entityType=${targetType} blockingKey=${blockingAttr} maxClusterSize=${clusterMax} titleAttribute=${titleAttr}`);

    // One record beyond the model's own limit is refused by the guard deterministically, for ever.
    // Both numbers are derived, so this stays honest whatever archetype the corpus put in front.
    const overflow = 4;
    const total = clusterMax + overflow;
    const shared = `POISON-${randomUUID().slice(0, 8)}`;
    const before = backlog();
    // A certification corpus is NOT a clean slate: this one still carries 1262 events an operator
    // dead-lettered BY HAND during the incident that motivated this whole correction. Every
    // quarantine assertion below is therefore a DELTA against a baseline taken right now — an
    // absolute "=== 0" or "=== overflow" would be measuring the corpus's history, not this fault.
    const quarantineBaseline = (consumer) => Number(psqlValue(
      `SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()${consumer ? ` WHERE consumer='${consumer}'` : ""}`, { env }));
    const baseMatching = quarantineBaseline("matching");
    const baseAll = quarantineBaseline(null);
    const records = Array.from({ length: total }, (_, i) =>
      poisonRecord(model, targetType, shared, `Отравленное событие ${i}`));
    const load = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records, rejections: [], reason: "P2-I5: детерминированно отказывающие события" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "poison-accepted-at-ingest", load.status === 202, `status=${load.status}`);

    // The window is DERIVED from the shipped policy, not hand-tuned: budget failures, each waiting
    // its own backoff, plus tick granularity and the three stable zero-backlog samples. A widened
    // window is exactly how a red gate is quietly made green, so it is computed, not chosen.
    const budget = Number(psqlValue("SELECT mdm_delivery.pipeline_retry_budget('matching')", { env }));
    const backoffSeconds = Number(psqlValue(
      "SELECT coalesce(sum(extract(epoch FROM mdm_delivery.pipeline_retry_delay('matching', g))), 0) "
      + `FROM generate_series(1, ${Math.max(1, budget - 1)}) g`, { env }));
    const window = Math.ceil(backoffSeconds + budget * 2 + 60);
    const drained = await waitBacklogZero(window);
    const after = backlog();

    const scoped = `SELECT count(*) FROM mdm_delivery.delivery_attempt a JOIN mdm_delivery.outbox_event o`
      + ` ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id`
      + ` JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id`
      + ` WHERE sr.external_id LIKE '${shared}-%'`;
    const guardFailures = Number(psqlValue(`${scoped} AND a.error_code LIKE 'event:55000%'`, { env }));
    const quarantinedRun = Number(psqlValue(`${scoped} AND a.status='dead-lettered'`, { env }));
    const quarantinedMatching = Number(psqlValue(
      "SELECT quarantined_events FROM mdm_api.ops_pipeline_quarantine() WHERE consumer='matching'", { env })) - baseMatching;
    const quarantinedElsewhere = Number(psqlValue(
      "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env })) - baseAll - quarantinedMatching;
    const clusterMembers = Number(psqlValue(
      "SELECT coalesce(max(c),0) FROM (SELECT count(*) AS c FROM mdm_data.entity_membership m"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=m.tenant_id AND sr.id=m.source_record_id"
      + ` WHERE m.removed_at IS NULL AND sr.external_id LIKE '${shared}-%'`
      + " GROUP BY m.master_entity_id) x", { env }));

    // The guard must actually have fired. Without this the whole scenario can pass having injected
    // nothing, which is precisely how the previous version could go green on a corpus whose
    // archetype did not match the hardcoded payload.
    record(scenario, "fault-actually-injected", guardFailures > 0,
      `попыток с event:55000 по этому ключу: ${guardFailures}`);
    record(scenario, "cluster-reached-the-model-limit", clusterMembers === clusterMax,
      `в кластере ${clusterMembers} участников при лимите модели ${clusterMax}`);
    record(scenario, "deterministic-failure-does-not-block-forever", drained >= 0,
      drained >= 0
        ? `backlog сошёлся за ${drained}s (окно ${window}s выведено из бюджета ${budget} и backoff ${backoffSeconds}s)`
        : `backlog не сошёлся за ${window}s (${before} -> ${after})`);
    // EXACTLY the overflow, not "> 0": burying everything would also drain the backlog.
    record(scenario, "exactly-the-overflow-is-quarantined", quarantinedRun === overflow,
      `в карантине ${quarantinedRun} при ожидаемых ${overflow} (загружено ${total}, лимит ${clusterMax})`);
    record(scenario, "quarantine-is-not-collateral", quarantinedElsewhere === 0 && quarantinedMatching === overflow,
      `прирост карантина: matching=${quarantinedMatching} (ожидалось ${overflow}), прочие consumer'ы=${quarantinedElsewhere}`
      + ` (базовая линия корпуса: matching=${baseMatching}, всего=${baseAll})`);

    // Every quarantined event reached a terminal state INSIDE the declared budget, and took more
    // than one attempt — a budget of 1 would "terminate" instantly and prove nothing about retry.
    const attemptSpread = psqlValue(
      `SELECT coalesce(min(n),0)||'-'||coalesce(max(n),0) FROM (SELECT count(*) AS n FROM mdm_delivery.delivery_attempt a`
      + ` JOIN mdm_delivery.outbox_event o ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id`
      + ` JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id`
      + ` WHERE sr.external_id LIKE '${shared}-%' AND a.consumer='matching' AND a.status <> 'delivered'`
      + ` GROUP BY a.event_id) x`, { env });
    const [minAttempts, maxAttempts] = attemptSpread.split("-").map(Number);
    record(scenario, "terminal-within-the-declared-budget",
      maxAttempts > 0 && maxAttempts <= budget && minAttempts >= 2,
      `попыток на событие: ${attemptSpread} при бюджете ${budget}`);

    // The gauge an operator watches must equal the log of record, not a stale cached value. Compared
    // as ABSOLUTES on both sides (the gauge cannot know about a probe's baseline).
    const sqlMatchingAbsolute = Number(psqlValue(
      "SELECT quarantined_events FROM mdm_api.ops_pipeline_quarantine() WHERE consumer='matching'", { env }));
    const quarantineMetric = await poll("quarantine gauge catches up with the database", async () => {
      const value = scrapeMetrics({ env }).get('datapulse_pipeline_quarantined_events{consumer="matching"}');
      return Number(value) === sqlMatchingAbsolute ? value : null;
    }, { timeoutMs: 90_000, intervalMs: 5000 }).catch(() => scrapeMetrics({ env }).get('datapulse_pipeline_quarantined_events{consumer="matching"}'));
    record(scenario, "metric-equals-the-database", Number(quarantineMetric) === sqlMatchingAbsolute && sqlMatchingAbsolute > 0,
      `метрика=${quarantineMetric} SQL=${sqlMatchingAbsolute}`);

    // The operator inventory is the surface the runbook sends a human to, so it is asserted through
    // the real HTTP path with the real authority, not read out of the database.
    // Scoped to THIS run's events: the inventory also legitimately holds events an operator
    // dead-lettered by hand before V0040 existed, so "at least overflow rows" would pass on corpus
    // history alone.
    const runIds = new Set(psql(
      "SELECT DISTINCT a.event_id::text FROM mdm_delivery.delivery_attempt a"
      + " JOIN mdm_delivery.outbox_event o ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id"
      + ` WHERE sr.external_id LIKE '${shared}-%' AND a.status='dead-lettered'`,
      { env }).out.split("\n").map((s) => s.trim()).filter(Boolean));
    const inventory = await api("GET", "/pipeline/quarantine?limit=200", tokens.operator);
    const listed = (inventory.body?.items ?? []).filter((e) => e.consumer === "matching" && runIds.has(e.eventId));
    record(scenario, "quarantine-visible-in-operator-inventory",
      inventory.status === 200 && listed.length === overflow && listed.every((e) => e.lastErrorCode),
      `status=${inventory.status}, событий ЭТОГО прогона в инвентаре=${listed.length}/${overflow}, у всех есть lastErrorCode=${listed.every((e) => e.lastErrorCode)}`);

    const inv = invariantsClean();
    record(scenario, "invariants-intact", inv.ok, inv.ok ? "verify-invariants чист" : inv.detail);
    scenario.detail = {
      entityType: targetType, blockingAttr, clusterMax, loaded: total, expectedQuarantine: overflow,
      sharedBlockingKey: shared, backlogBefore: before, backlogAfter: after,
      budget, backoffSeconds, derivedWindowSeconds: window, drainedSeconds: drained,
      guardFailures, quarantinedRun, attemptSpread,
    };
    poison = { shared, blockingAttr, overflow, clusterMax, model, baseMatching, baseAll };
  }

  // ============================================================================================
  // 7. A poison event must not STARVE the pipeline. Quarantine alone is not enough: while the
  // budget is being spent, the failing events are the oldest by occurred_at and the claim is
  // ordered by occurred_at, so without the backoff due-time predicate a batch-sized head of poison
  // events refills every tick and unrelated work never gets a slot.
  // ============================================================================================
  {
    const scenario = { name: "poison-does-not-starve-the-pipeline", checks: [] };
    scenarios.push(scenario);
    log("сценарий: отравленные события не должны голодать остальной конвейер");

    const model = poison?.model ?? publishedModel(targetType);
    const blockingAttr = poison?.blockingAttr ?? model?.matching?.blockingKeys?.[0]?.[0];
    const clusterMax = Number(model?.matching?.maxClusterSize);
    const batchSize = 25;
    const starve = `STARVE-${randomUUID().slice(0, 8)}`;
    // More overflow events than one batch, ingested FIRST so they are the oldest by occurred_at.
    const poisonCount = clusterMax + batchSize + 5;
    const poisonRecords = Array.from({ length: poisonCount }, (_, i) =>
      poisonRecord(model, targetType, starve, `Голодание ${i}`));
    const poisonLoad = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records: poisonRecords, rejections: [], reason: "P2-I5: голова очереди из отравленных событий" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "poison-head-accepted", poisonLoad.status === 202, `status=${poisonLoad.status}, событий=${poisonCount}`);

    // Now one unrelated, perfectly healthy record BEHIND them in the queue.
    const cleanKey = `CLEAN-${randomUUID().slice(0, 8)}`;
    const cleanExternalId = `clean-${randomUUID()}`;
    const cleanRecord = poisonRecord(model, targetType, cleanKey, "Посторонняя запись", cleanExternalId);
    const cleanLoad = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records: [cleanRecord], rejections: [], reason: "P2-I5: посторонняя запись позади отравленных" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "unrelated-record-accepted", cleanLoad.status === 202, `status=${cleanLoad.status}`);

    // The clean record must become a master WHILE poison events are still non-terminal — sampled
    // during the window, not inferred afterwards, so "it got through once everything else finished"
    // cannot pass as "it was never starved".
    const membershipSql = "SELECT count(*) FROM mdm_data.entity_membership m"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=m.tenant_id AND sr.id=m.source_record_id"
      + ` WHERE m.removed_at IS NULL AND sr.external_id = '${cleanExternalId}'`;
    // pipeline_event_state is keyed by (tenant, event, consumer) and deliberately exposes no
    // aggregate id — the route to the source record runs through the outbox event.
    const pendingPoisonSql = "SELECT count(*) FROM mdm_delivery.pipeline_event_state s"
      + " JOIN mdm_delivery.outbox_event o ON o.tenant_id=s.tenant_id AND o.event_id=s.event_id"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id"
      + ` WHERE sr.external_id LIKE '${starve}-%' AND s.consumer='matching' AND s.state IN ('pending','waiting')`;
    let progressedWhileBlocked = false;
    let observedPendingPoison = 0;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const stillPoisoned = Number(psqlValue(pendingPoisonSql, { env }));
      if (Number(psqlValue(membershipSql, { env })) > 0) {
        progressedWhileBlocked = stillPoisoned > 0;
        observedPendingPoison = stillPoisoned;
        break;
      }
      if (stillPoisoned === 0) break;
      await sleep(3000);
    }
    record(scenario, "unrelated-work-proceeds-while-poison-is-unresolved", progressedWhileBlocked,
      progressedWhileBlocked
        ? `посторонняя запись стала мастером, пока ${observedPendingPoison} отравленных событий ещё не терминальны`
        : "посторонняя запись не прошла, пока отравленные события оставались необработанными");

    const drain = await waitBacklogZero(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
    record(scenario, "converges-without-manual-repair", drain >= 0,
      drain >= 0 ? `backlog сошёлся за ${drain}s` : "backlog не сошёлся");
    scenario.detail = { poisonCount, batchSize, cleanExternalId, observedPendingPoison };
  }

  // ============================================================================================
  // 8. A transient INFRASTRUCTURE failure must not spend the budget that belongs to an event.
  //
  // The existing database-outage scenario cannot prove this and would be a false PASS: with the
  // database fully down the acknowledgement itself fails, so NO attempt rows are written at all and
  // "no mass dead-lettering" is true trivially. The fault here is deliberately PARTIAL — the
  // business function is revoked while record_delivery_attempt keeps working — so failures really
  // are recorded and really could have burned the budget.
  // ============================================================================================
  {
    const scenario = { name: "transient-outage-does-not-quarantine", checks: [] };
    scenarios.push(scenario);
    log("сценарий: инфраструктурный отказ не должен сжигать бюджет события");

    const model = poison?.model ?? publishedModel(targetType);
    const quarantineBefore = Number(psqlValue(
      "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env }));
    const budget = Number(psqlValue("SELECT mdm_delivery.pipeline_retry_budget('matching')", { env }));

    const revoke = psql("REVOKE EXECUTE ON FUNCTION mdm_api.add_membership(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, uuid, jsonb, text) FROM app_runtime;",
      { env, allowFail: true });
    record(scenario, "partial-fault-injected", revoke.status === 0,
      `REVOKE add_membership -> ${revoke.status} ${revoke.err.slice(0, 120)}`);

    const key = `TRANSIENT-${randomUUID().slice(0, 8)}`;
    const count = 20;
    const records = Array.from({ length: count }, (_, i) =>
      poisonRecord(model, targetType, `${key}-${i}`, `Инфраструктурный отказ ${i}`));
    const load = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records, rejections: [], reason: "P2-I5: инфраструктурный отказ" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "records-accepted-during-fault", load.status === 202, `status=${load.status}`);

    // Wait until failures have accumulated PAST the budget. If the classifier were wrong, this is
    // exactly the point at which the events would be quarantined.
    const failuresSql = "SELECT coalesce(max(n),0) FROM (SELECT count(*) AS n FROM mdm_delivery.delivery_attempt a"
      + " JOIN mdm_delivery.outbox_event o ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id"
      + ` WHERE sr.external_id LIKE '${key}-%'`
      + " AND a.consumer='matching' AND a.status='retryable-failure' GROUP BY a.event_id) x";
    let maxFailures = 0;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      maxFailures = Number(psqlValue(failuresSql, { env }));
      if (maxFailures > budget) break;
      await sleep(5000);
    }
    const transientRows = Number(psqlValue(
      "SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE failure_class='infrastructure'", { env }));
    const quarantineDuring = Number(psqlValue(
      "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env }));

    record(scenario, "failures-really-accumulated-past-the-budget", maxFailures > budget,
      `максимум отказов на событие: ${maxFailures} при бюджете ${budget}`);
    record(scenario, "infrastructure-class-was-recorded", transientRows > 0,
      `строк с failure_class=infrastructure: ${transientRows}`);
    record(scenario, "no-false-quarantine-during-the-outage", quarantineDuring === quarantineBefore,
      `карантин ${quarantineBefore} -> ${quarantineDuring} (бюджет события не сгорел на инфраструктуре)`);

    const restore = psql("GRANT EXECUTE ON FUNCTION mdm_api.add_membership(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, uuid, jsonb, text) TO app_runtime;",
      { env, allowFail: true });
    record(scenario, "fault-removed", restore.status === 0, `GRANT -> ${restore.status} ${restore.err.slice(0, 120)}`);

    const drain = await waitBacklogZero(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
    record(scenario, "converges-after-recovery", drain >= 0,
      drain >= 0 ? `backlog сошёлся за ${drain}s` : "backlog не сошёлся после восстановления");
    const landed = Number(psqlValue(
      "SELECT count(*) FROM (SELECT sr.id FROM mdm_data.source_record sr"
      + " JOIN mdm_data.entity_membership m ON m.tenant_id=sr.tenant_id AND m.source_record_id=sr.id AND m.removed_at IS NULL"
      + ` WHERE sr.external_id LIKE '${key}-%' GROUP BY sr.id HAVING count(*) = 1) x`, { env }));
    record(scenario, "every-record-lands-exactly-once-after-recovery", landed === count,
      `ровно по одному членству получили ${landed} из ${count} записей`);
    const quarantineAfter = Number(psqlValue(
      "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env }));
    record(scenario, "recovery-produced-no-quarantine", quarantineAfter === quarantineBefore,
      `карантин после восстановления: ${quarantineAfter} (было ${quarantineBefore})`);
    scenario.detail = { count, budget, maxFailures, transientRows, quarantineBefore, quarantineDuring, quarantineAfter };
  }

  // ============================================================================================
  // 9. Redrive: authority-bound, audited, converging to exactly ONE business result.
  // ============================================================================================
  {
    const scenario = { name: "redrive-authority-and-convergence", checks: [] };
    scenarios.push(scenario);
    log("сценарий: redrive — права, отсутствие побочных эффектов и ровно один бизнес-результат");

    // Scope to THIS run's poison events. The inventory legitimately also holds events an operator
    // dead-lettered by hand long before this run; redriving one of those would prove nothing about
    // the fault under test and would mutate unrelated corpus history.
    const runEventIds = new Set(psql(
      "SELECT DISTINCT a.event_id::text FROM mdm_delivery.delivery_attempt a"
      + " JOIN mdm_delivery.outbox_event o ON o.tenant_id=a.tenant_id AND o.event_id=a.event_id"
      + " JOIN mdm_data.source_record sr ON sr.tenant_id=o.tenant_id AND sr.id=o.aggregate_id"
      + ` WHERE sr.external_id LIKE '${poison.shared}-%' AND a.status='dead-lettered'`,
      { env }).out.split("\n").map((s) => s.trim()).filter(Boolean));
    const quarantineBeforeRedrive = Number(psqlValue(
      "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env }));
    const target = (await api("GET", "/pipeline/quarantine?limit=200", tokens.operator)).body?.items ?? [];
    const runQuarantined = target.filter((e) => e.consumer === "matching" && runEventIds.has(e.eventId));
    const victim = runQuarantined[0];
    record(scenario, "a-quarantined-event-is-available", !!victim && runEventIds.size === poison.overflow,
      victim
        ? `eventId=${victim.eventId} lastErrorCode=${victim.lastErrorCode}; событий этого прогона в карантине=${runEventIds.size}`
        : `в карантине нет событий ЭТОГО прогона (найдено ${runEventIds.size})`);

    if (victim) {
      const countsSql = "SELECT (SELECT count(*) FROM mdm_delivery.delivery_attempt)||'|'"
        + "||(SELECT count(*) FROM mdm_delivery.command_receipt)||'|'"
        + "||(SELECT count(*) FROM mdm_audit.audit_event)||'|'"
        + "||(SELECT count(*) FROM mdm_delivery.delivery_redrive)";
      const beforeCounts = psqlValue(countsSql, { env });

      // Every denial path, each asserted to leave the three append-only tables byte-identical —
      // a 403 that still wrote a row would be a far worse defect than a 200.
      const denials = [];
      for (const [label, token] of [["steward", tokens.reviewer], ["ingest", tokens.ingest]]) {
        const denied = await api("POST", `/pipeline/quarantine/${victim.eventId}/redrive`, token, {
          body: { consumer: "matching", reason: "неавторизованная попытка" },
          idempotencyKey: randomUUID(), correlationId: randomUUID(),
        });
        denials.push(`${label}=${denied.status}`);
      }
      const anonymous = await api("POST", `/pipeline/quarantine/${victim.eventId}/redrive`, null, {
        body: { consumer: "matching", reason: "аноним" },
        idempotencyKey: randomUUID(), correlationId: randomUUID(),
      });
      denials.push(`anonymous=${anonymous.status}`);
      const afterDenials = psqlValue(countsSql, { env });
      record(scenario, "unauthorized-redrive-is-refused", denials.every((d) => /=(401|403)$/.test(d)),
        denials.join(" "));
      record(scenario, "unauthorized-redrive-has-zero-side-effects", beforeCounts === afterDenials,
        `attempts|receipts|audit|redrives: ${beforeCounts} -> ${afterDenials}`);

      // A live (non-quarantined) event cannot be redriven: redrive is not a "nudge".
      const liveEvent = psqlValue(
        "SELECT event_id FROM mdm_delivery.pipeline_event_state WHERE consumer='matching' AND state='delivered' LIMIT 1", { env });
      if (liveEvent) {
        const notQuarantined = await api("POST", `/pipeline/quarantine/${liveEvent}/redrive`, tokens.operator, {
          body: { consumer: "matching", reason: "попытка redrive не карантинного события" },
          idempotencyKey: randomUUID(), correlationId: randomUUID(),
        });
        record(scenario, "delivered-event-cannot-be-redriven", notQuarantined.status >= 400 && notQuarantined.status < 500,
          `status=${notQuarantined.status}`);
      }

      // Fix the cause the way an operator would: publish a model version whose limit accommodates
      // the cluster. The guard reads the LATEST published definition, so this is a real fix.
      // Same two-step path the fixture builder uses: create the next version, then publish it.
      // The cluster guard reads the LATEST published definition, so this is a genuine fix of the
      // cause and not a way of tricking the probe.
      // The versions endpoint returns a paged envelope, not a bare array.
      const versions = (await api("GET", `/models/${targetType}/versions`, tokens.ingest)).body?.items ?? [];
      const baseVersion = Math.max(...versions.map((v) => Number(v.version) || 0), 1);
      const fixed = JSON.parse(JSON.stringify(poison.model));
      fixed.matching.maxClusterSize = poison.clusterMax + poison.overflow + 5;
      fixed.version = baseVersion + 1;
      const created = await api("POST", "/models", tokens.ingest, {
        body: { modelId: targetType, definition: fixed, reason: "P2-I5: лимит кластера поднят для redrive" },
        idempotencyKey: randomUUID(), correlationId: randomUUID(),
      });
      const publish = await api("POST", `/models/${targetType}/publish`, tokens.ingest, {
        body: { baseVersion: fixed.version, reason: "P2-I5: публикация исправленной модели перед redrive" },
        idempotencyKey: randomUUID(), correlationId: randomUUID(),
      });
      await poll(`model ${targetType} republished`, async () => {
        const r = await api("GET", `/models/${targetType}`, tokens.ingest);
        return r.status === 200 && Number(r.body?.version) === fixed.version ? true : null;
      }, { timeoutMs: 120_000, intervalMs: 3000 }).catch(() => null);
      const effective = Number(publishedModel(targetType)?.matching?.maxClusterSize);
      record(scenario, "cause-is-fixed-before-redrive",
        created.status === 202 && publish.status === 202 && effective === fixed.matching.maxClusterSize,
        `create=${created.status} publish=${publish.status}, действующий maxClusterSize=${effective}`);

      const quarantined = runQuarantined;
      const idempotencyKey = randomUUID();
      const first = await api("POST", `/pipeline/quarantine/${victim.eventId}/redrive`, tokens.operator, {
        body: { consumer: "matching", reason: "лимит кластера модели поднят, версия v2 опубликована" },
        idempotencyKey, correlationId: randomUUID(),
      });
      record(scenario, "authorized-redrive-accepted", first.status === 202, `status=${first.status}`);
      const replay = await api("POST", `/pipeline/quarantine/${victim.eventId}/redrive`, tokens.operator, {
        body: { consumer: "matching", reason: "лимит кластера модели поднят, версия v2 опубликована" },
        idempotencyKey, correlationId: randomUUID(),
      });
      record(scenario, "redrive-is-idempotent",
        replay.status === 202 && replay.body?.commandId === first.body?.commandId,
        `повтор с тем же ключом -> ${replay.status}, commandId совпал: ${replay.body?.commandId === first.body?.commandId}`);
      const redriveRows = Number(psqlValue(
        `SELECT count(*) FROM mdm_delivery.delivery_redrive WHERE event_id='${victim.eventId}' AND consumer='matching'`, { env }));
      record(scenario, "replay-did-not-create-a-second-watermark", redriveRows === 1,
        `строк delivery_redrive для этого события: ${redriveRows}`);

      for (const entry of quarantined.filter((e) => e.consumer === "matching" && e.eventId !== victim.eventId)) {
        await api("POST", `/pipeline/quarantine/${entry.eventId}/redrive`, tokens.operator, {
          body: { consumer: "matching", reason: "лимит кластера модели поднят, версия v2 опубликована" },
          idempotencyKey: randomUUID(), correlationId: randomUUID(),
        });
      }

      const drain = await waitBacklogZero(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
      record(scenario, "redriven-work-converges", drain >= 0,
        drain >= 0 ? `backlog сошёлся за ${drain}s` : "backlog не сошёлся после redrive");

      // "Exactly one" — counted as === 1 per record, never as "no duplicates", because zero results
      // would also produce no duplicates and would silently pass.
      const exactlyOne = Number(psqlValue(
        "SELECT count(*) FROM (SELECT sr.id FROM mdm_data.source_record sr"
        + " JOIN mdm_data.entity_membership m ON m.tenant_id=sr.tenant_id AND m.source_record_id=sr.id AND m.removed_at IS NULL"
        + ` WHERE sr.external_id LIKE '${poison.shared}-%' GROUP BY sr.id HAVING count(*) = 1) x`, { env }));
      const loadedForKey = Number(psqlValue(
        `SELECT count(*) FROM mdm_data.source_record WHERE external_id LIKE '${poison.shared}-%'`, { env }));
      record(scenario, "exactly-one-business-result-per-record", exactlyOne === loadedForKey && loadedForKey > 0,
        `ровно одно членство у ${exactlyOne} из ${loadedForKey} записей`);

      // Back to the corpus's own baseline plus unrelated poison events. The inventory can contain
      // dead-letters from earlier scenarios and from an older run; a redrive of THIS run's events
      // must remove exactly its own rows and leave every other quarantine entry untouched.
      const stillQuarantined = Number(psqlValue(
        "SELECT coalesce(sum(quarantined_events),0) FROM mdm_api.ops_pipeline_quarantine()", { env }));
      const expectedQuarantine = quarantineBeforeRedrive - runQuarantined.length;
      record(scenario, "quarantine-clears-after-redrive", stillQuarantined === expectedQuarantine,
        `в карантине осталось ${stillQuarantined}, ожидаемо ${expectedQuarantine} после redrive ${runQuarantined.length} событий`);

      // The redrive is audited, and the history it re-opened was never rewritten.
      const audited = Number(psqlValue(
        `SELECT count(*) FROM mdm_audit.audit_event WHERE action='pipeline-event.redriven' AND object_id='${victim.eventId}'`, { env }));
      record(scenario, "redrive-is-audited", audited >= 1, `аудит-записей pipeline-event.redriven: ${audited}`);
      const historyKept = Number(psqlValue(
        `SELECT count(*) FROM mdm_delivery.delivery_attempt a WHERE a.event_id='${victim.eventId}' AND a.status='dead-lettered'`, { env }));
      record(scenario, "history-is-append-only-after-redrive", historyKept >= 1,
        `прежние dead-lettered попытки сохранены: ${historyKept}`);

      const inv = invariantsClean();
      record(scenario, "invariants-intact", inv.ok, inv.ok ? "verify-invariants чист" : inv.detail);
      scenario.detail = {
        eventId: victim.eventId, denials, redriveRows, exactlyOne, loadedForKey, audited,
        quarantineBeforeRedrive, expectedQuarantine, stillQuarantined,
      };
    }
  }

  // ============================================================================================
  const realNotifications = notifications.filter((n) => n.alertname);
  const firedNames = [...new Set(realNotifications.filter((n) => n.status === "firing").map((n) => n.alertname))];
  const resolvedNames = [...new Set(realNotifications.filter((n) => n.status === "resolved").map((n) => n.alertname))];
  const notificationPathProven = firedNames.length > 0 && resolvedNames.length > 0;
  scenarios.push({
    name: "notification-path",
    checks: [{
      name: "real-webhook-fire-and-clear",
      passed: notificationPathProven,
      observed: `firing=${firedNames.join(",") || "-"} resolved=${resolvedNames.join(",") || "-"} (${realNotifications.length} доставок)`,
    }],
  });
  process.stdout.write(`    ${notificationPathProven ? "[OK]  " : "[FAIL]"} real-webhook-fire-and-clear — firing=${firedNames.join(",") || "-"} resolved=${resolvedNames.join(",") || "-"}\n`);
  if (!notificationPathProven) findings.push({ severity: "high", scenario: "notification-path", check: "real-webhook-fire-and-clear", detail: "не наблюдался реальный цикл доставки уведомлений" });

  sink.close();
  const allChecks = scenarios.flatMap((s) => s.checks);
  const passed = allChecks.every((c) => c.passed);
  const evidence = {
    verdict: passed ? "PASS" : "FAIL",
    baselineInvariants: baseline,
    scenarios, notifications, findings,
  };
  const path = writeEvidence("chaos", evidence);
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`CHAOS: ${passed ? "PASS" : "FAIL"} — ${allChecks.filter((c) => c.passed).length}/${allChecks.length} проверок в ${scenarios.length} сценариях\n`);
  process.exitCode = passed ? 0 : 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[chaos] ERROR: ${error.message}\n${error.stack}\n`);
  process.exitCode = 1;
} finally {
  if (openSink) { try { openSink.close(); } catch { /* already closed */ } }
}
