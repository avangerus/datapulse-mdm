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
  };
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
    // the claim function: ticks keep being attempted and keep failing, which is exactly the
    // "ticks-failing" state the health indicator exists to detect. Reversible with a GRANT.
    scenario.note = "отключение конвейера конфигурацией (PIPELINE_ENABLED=false) продукт намеренно "
      + "считает решением оператора (health «disabled», UP), а не отказом; поэтому инъекция здесь "
      + "иная — воркер остаётся включённым и теряет право выполнять свою работу";

    const revoke = psql("REVOKE EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) FROM app_worker;", { env, allowFail: true });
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

    const restore = psql("GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) TO app_worker;", { env, allowFail: true });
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
  // ============================================================================================
  {
    const scenario = { name: "poison-event-quarantine", checks: [] };
    scenarios.push(scenario);
    log("сценарий: событие, отказ по которому детерминирован");

    const before = backlog();
    // A cluster that already sits at the model's limit: every further record with the same blocking
    // key is refused by the guard, deterministically, for ever.
    const shared = `POISON-${randomUUID().slice(0, 8)}`;
    const records = Array.from({ length: 12 }, (_, i) => {
      const payload = { legalName: `Отравленное событие ${i}`, registryCode: shared, region: "Москва" };
      return { sourceEntityType: targetType, externalId: `poison-${randomUUID()}`, schemaVersion: 1, payload, checksum: checksumOf(payload) };
    });
    const load = await api("POST", "/ingestion-batches/load", tokens.ingest, {
      body: { sourceSystem: "crm", records, rejections: [], reason: "P2-I5: детерминированно отказывающие события" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    record(scenario, "poison-accepted-at-ingest", load.status === 202, `status=${load.status}`);

    const drained = await waitBacklogZero(240);
    const after = backlog();
    const deadLettered = Number(psqlValue("SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE status='dead-lettered'", { env }));
    record(scenario, "deterministic-failure-does-not-block-forever", drained >= 0,
      drained >= 0
        ? `backlog сошёлся за ${drained}s`
        : `backlog не сошёлся за 240s (${before} -> ${after}); детерминированно отказывающие события переклеймиваются бесконечно`);
    record(scenario, "deterministic-failure-is-quarantined", deadLettered > 0 || drained >= 0,
      `dead-lettered: ${deadLettered}`);
    scenario.detail = { sharedBlockingKey: shared, backlogBefore: before, backlogAfter: after, deadLettered };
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
