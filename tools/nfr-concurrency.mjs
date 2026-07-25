// P2-I5 (macro outcome B, first half) — hot concurrent WRITE scenarios of the real product, not
// synthetic SELECT contention.
//
// What each scenario has to prove, and why it is the interesting case:
//   * identical concurrent replays of one command produce exactly ONE business effect (idempotency
//     under true concurrency, not under a sequential retry);
//   * concurrent replays that disagree on the body produce exactly one effect and an explicit
//     conflict for the rest — never two different effects under one key;
//   * concurrent stewardship writes on the SAME record do not lose an update and do not leave a
//     half-applied state;
//   * concurrent snapshot builds on one subscription do not produce two live generations;
//   * concurrent merges of one duplicate case do not double-attach a source record.
//
// Deadlocks are counted from the database's own statistics before and after: an unexplained 40P01
// is a finding, and "no deadlocks because nothing ran concurrently" is excluded by asserting that
// each scenario really issued its requests in parallel.
//
// Usage: node tools/nfr-concurrency.mjs
import { randomUUID } from "node:crypto";
import { IDENTITIES, api, clientToken, loadEnv, passwordToken, poll, psql, psqlValue, sleep } from "./nfr/stack.mjs";
import { checksumOf } from "./nfr/fixture-model.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const env = loadEnv();
const scenarios = [];
const findings = [];

function log(message) { process.stdout.write(`[concurrency] ${message}\n`); }
function record(scenario, name, passed, observed) {
  scenario.checks.push({ name, passed, observed });
  process.stdout.write(`    ${passed ? "[OK]  " : "[FAIL]"} ${name} — ${observed}\n`);
  if (!passed) findings.push({ severity: "high", scenario: scenario.name, check: name, detail: observed });
}

const count = (sql) => Number(psqlValue(sql, { env }) || 0);
const deadlocks = () => count("SELECT deadlocks FROM pg_stat_database WHERE datname='datapulse'");

async function main() {
  const tokens = {
    ingest: await passwordToken("ingest-user", "INGEST_USER_PASSWORD", env),
    reviewer: await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env),
    executor: await passwordToken("executor-user", "EXECUTOR_USER_PASSWORD", env),
    admin: await clientToken(IDENTITIES.deliveryAdminClientId, "DELIVERY_ADMIN_CLIENT_SECRET", env),
    consumerA: await clientToken(IDENTITIES.consumerAClientId, "CONSUMER_A_CLIENT_SECRET", env),
  };
  const targetType = psqlValue("SELECT entity_type FROM mdm_data.master_entity GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", { env });
  if (!targetType) throw new Error("в базе нет мастер-записей — сначала соберите корпус");
  const deadlocksBefore = deadlocks();

  // ============================================================================================
  {
    const scenario = { name: "idempotent-replay-identical", checks: [] };
    scenarios.push(scenario);
    log("сценарий: 12 одновременных идентичных повторов одной команды");
    const key = randomUUID();
    const externalId = `conc-identical-${randomUUID()}`;
    const payload = { legalName: "Конкурентный повтор", registryCode: `CONC-${randomUUID().slice(0, 8)}`, region: "Москва" };
    const body = { sourceSystem: "crm", sourceEntityType: targetType, externalId, schemaVersion: 1, payload, checksum: checksumOf(payload) };
    const before = count("SELECT count(*) FROM mdm_data.source_record_version");

    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      api("POST", "/source-records", tokens.ingest, { body, idempotencyKey: key, correlationId: randomUUID() }).catch(() => ({ status: 0 }))));
    const wallMs = Date.now() - started;
    const totalRequestMs = results.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);

    const accepted = results.filter((r) => r.status === 202);
    const ids = new Set(accepted.map((r) => r.body?.commandId));
    const after = count("SELECT count(*) FROM mdm_data.source_record_version");
    const rows = count(`SELECT count(*) FROM mdm_data.source_record WHERE external_id='${externalId}'`);

    record(scenario, "requests-were-really-parallel", wallMs < totalRequestMs, `стена ${wallMs}ms против суммы ${totalRequestMs}ms`);
    record(scenario, "all-accepted", accepted.length === results.length, `${accepted.length}/${results.length} приняты`);
    record(scenario, "single-command-id", ids.size === 1, `различных commandId: ${ids.size}`);
    record(scenario, "single-business-effect", after - before === 1 && rows === 1, `версий +${after - before}, строк источника ${rows}`);
    scenario.detail = { key, externalId, wallMs, totalRequestMs };
  }

  // ============================================================================================
  {
    const scenario = { name: "idempotent-replay-divergent", checks: [] };
    scenarios.push(scenario);
    log("сценарий: одновременные повторы одного ключа с РАЗНЫМИ телами");
    const key = randomUUID();
    const before = count("SELECT count(*) FROM mdm_data.source_record_version");
    const bodies = Array.from({ length: 8 }, (_, i) => {
      const payload = { legalName: `Расхождение ${i}`, registryCode: `DIVERGE-${i}-${randomUUID().slice(0, 6)}`, region: "Казань" };
      return { sourceSystem: "crm", sourceEntityType: targetType, externalId: `conc-diverge-${i}-${randomUUID()}`, schemaVersion: 1, payload, checksum: checksumOf(payload) };
    });
    const results = await Promise.all(bodies.map((body) =>
      api("POST", "/source-records", tokens.ingest, { body, idempotencyKey: key, correlationId: randomUUID() }).catch(() => ({ status: 0 }))));
    const after = count("SELECT count(*) FROM mdm_data.source_record_version");
    const accepted = results.filter((r) => r.status === 202).length;
    const conflicts = results.filter((r) => r.status === 409).length;

    record(scenario, "exactly-one-accepted", accepted === 1, `принято ${accepted}, конфликтов ${conflicts}, прочих ${results.length - accepted - conflicts}`);
    record(scenario, "others-are-explicit-conflicts", accepted + conflicts === results.length, `статусы ${JSON.stringify(results.map((r) => r.status))}`);
    record(scenario, "single-business-effect", after - before === 1, `версий +${after - before}`);
  }

  // ============================================================================================
  {
    const scenario = { name: "concurrent-stewardship-writes", checks: [] };
    scenarios.push(scenario);
    log("сценарий: конкурентные ручные значения на ОДНОЙ записи");
    const entityId = psqlValue(`SELECT id FROM mdm_data.master_entity WHERE entity_type='${targetType}' LIMIT 1`, { env });
    const detail = await api("GET", `/entities/${targetType}/${entityId}`, tokens.reviewer);
    const attribute = Object.keys(detail.body?.payload ?? {})[0];
    const overridesBefore = count("SELECT count(*) FROM mdm_data.manual_override");

    // The contract field is `validUntil` (ISO-8601). An unknown field is dropped silently by the
    // deserialiser, which is how a previous version of this scenario wrote NULL lifetimes and then
    // "verified" an activity predicate that no row could ever satisfy.
    const validUntil = new Date(Date.now() + 300_000).toISOString();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      api("POST", `/entities/${targetType}/${entityId}/overrides`, tokens.reviewer, {
        body: { attributePath: `/${attribute}`, value: `Конкурентное значение ${i}`, reason: "P2-I5 конкурентная stewardship-запись", validUntil },
        idempotencyKey: randomUUID(), correlationId: randomUUID(),
      }).catch(() => ({ status: 0 }))));
    const accepted = results.filter((r) => r.status === 202);
    const rejected = results.filter((r) => r.status >= 400);
    const overridesAfter = count("SELECT count(*) FROM mdm_data.manual_override");
    // "Active" is taken from the product's own read path (JdbcOverrideReadPort): not superseded and
    // either open-ended or not yet expired. Writing a different predicate here is how a check ends
    // up matching no row at all and passing for the wrong reason.
    const activeOnAttribute = count(
      `SELECT count(*) FROM mdm_data.manual_override WHERE master_entity_id='${entityId}' AND attribute_path='/${attribute}'`
      + " AND superseded_at IS NULL AND (valid_until IS NULL OR valid_until > clock_timestamp())");

    record(scenario, "every-answer-is-explicit", results.every((r) => r.status === 202 || (r.status >= 400 && r.status < 500)),
      `статусы ${JSON.stringify(results.map((r) => r.status))}`);
    record(scenario, "no-partial-state", overridesAfter - overridesBefore === accepted.length,
      `принято ${accepted.length}, строк прибавилось ${overridesAfter - overridesBefore}, отклонено ${rejected.length}`);
    // Both bounds matter. Upper: two live locks on one attribute would mean a lost update. Lower:
    // zero live locks after six accepted commands would mean the scenario proved nothing.
    record(scenario, "exactly-one-active-lock", accepted.length === 0 ? activeOnAttribute === 0 : activeOnAttribute === 1,
      `принято ${accepted.length} команд, активных ручных значений на атрибуте: ${activeOnAttribute}`);

    for (const r of accepted) {
      await api("POST", `/overrides/${r.body.commandId}/release`, tokens.reviewer, {
        body: { reason: "P2-I5 очистка после конкурентной пробы" }, idempotencyKey: randomUUID(), correlationId: randomUUID(),
      }).catch(() => null);
    }
  }

  // ============================================================================================
  {
    const scenario = { name: "concurrent-snapshot-builds", checks: [] };
    scenarios.push(scenario);
    log("сценарий: конкурентная сборка снапшотов по одной подписке");
    const subs = await api("GET", "/delivery/subscriptions", tokens.consumerA);
    const subscriptionId = (subs.body ?? [])[0]?.subscriptionId;
    if (!subscriptionId) {
      record(scenario, "subscription-available", false, "подписок нет — сценарий не выполнен (не считается PASS)");
    } else {
      const before = count("SELECT count(*) FROM mdm_delivery.delivery_snapshot");
      const results = await Promise.all(Array.from({ length: 5 }, () =>
        api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, tokens.consumerA, {
          body: {}, idempotencyKey: randomUUID(), correlationId: randomUUID(),
        }).catch(() => ({ status: 0 }))));
      const accepted = results.filter((r) => r.status === 202);
      record(scenario, "every-answer-is-explicit", results.every((r) => r.status === 202 || (r.status >= 400 && r.status < 500)),
        `статусы ${JSON.stringify(results.map((r) => r.status))}`);

      const snapshotIds = accepted.map((r) => r.body.commandId);
      for (const id of snapshotIds) {
        await poll(`snapshot ${id} settles`, async () => {
          const m = await api("GET", `/delivery/snapshots/${id}`, tokens.consumerA);
          return m.status === 200 && ["READY", "FAILED"].includes(m.body?.state) ? m.body : (m.status === 410 ? { state: "RECLAIMED" } : null);
        }, { timeoutMs: 240_000, intervalMs: 1000 }).catch(() => null);
      }
      const after = count("SELECT count(*) FROM mdm_delivery.delivery_snapshot");
      const building = count("SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE state='BUILDING'");
      // Two READY snapshots claiming the SAME generation would mean concurrent builds produced two
      // "current" answers for one subscription — the failure this scenario exists to detect.
      const duplicateGenerations = count(
        `SELECT count(*) FROM (SELECT generation FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${subscriptionId}' AND state='READY' GROUP BY generation HAVING count(*) > 1) d`);
      record(scenario, "no-snapshot-stuck-building", building === 0, `в состоянии BUILDING: ${building}`);
      record(scenario, "no-duplicate-ready-generation", duplicateGenerations === 0, `поколений с более чем одним READY-снапшотом: ${duplicateGenerations}`);
      record(scenario, "snapshots-accounted-for", after - before === accepted.length, `снапшотов +${after - before} при ${accepted.length} принятых`);
    }
  }

  // ============================================================================================
  {
    const scenario = { name: "concurrent-duplicate-resolution", checks: [] };
    scenarios.push(scenario);
    log("сценарий: конкурентное разрешение одного дубля");
    const caseRow = psql("SELECT id, entity_type FROM mdm_data.match_case WHERE status='open' LIMIT 1", { env }).out;
    if (!caseRow) {
      record(scenario, "pending-case-available", false, "нет открытых дублей — сценарий не выполнен (не считается PASS)");
    } else {
      const [caseId] = caseRow.split("|");
      const membershipsBefore = count("SELECT count(*) FROM mdm_data.entity_membership WHERE removed_at IS NULL");
      const results = await Promise.all(Array.from({ length: 4 }, () =>
        api("POST", `/match-cases/${caseId}/merge`, tokens.reviewer, {
          body: { reason: "P2-I5 конкурентное слияние дубля" }, idempotencyKey: randomUUID(), correlationId: randomUUID(),
        }).catch(() => ({ status: 0 }))));
      await sleep(8000);
      const accepted = results.filter((r) => r.status === 202).length;
      const membershipsAfter = count("SELECT count(*) FROM mdm_data.entity_membership WHERE removed_at IS NULL");
      const caseStatus = psqlValue(`SELECT status FROM mdm_data.match_case WHERE id='${caseId}'`, { env });
      const stillOpen = caseStatus === "open";
      const duplicateMemberships = count(
        "SELECT count(*) FROM (SELECT master_entity_id, source_record_id FROM mdm_data.entity_membership WHERE removed_at IS NULL GROUP BY 1,2 HAVING count(*) > 1) d");

      record(scenario, "every-answer-is-explicit", results.every((r) => r.status === 202 || (r.status >= 400 && r.status < 500)),
        `статусы ${JSON.stringify(results.map((r) => r.status))}`);
      record(scenario, "case-resolved-once", !stillOpen, `итоговый статус дубля: ${caseStatus}`);
      record(scenario, "no-duplicate-membership", duplicateMemberships === 0, `дублирующихся членств: ${duplicateMemberships}`);
      record(scenario, "membership-delta-bounded", membershipsAfter - membershipsBefore <= 1,
        `членств ${membershipsBefore} -> ${membershipsAfter} при ${accepted} принятых слияниях`);
    }
  }

  // ============================================================================================
  const deadlocksAfter = deadlocks();
  const globalScenario = { name: "global-invariants", checks: [] };
  scenarios.push(globalScenario);
  record(globalScenario, "no-new-deadlocks", deadlocksAfter === deadlocksBefore, `pg_stat_database.deadlocks ${deadlocksBefore} -> ${deadlocksAfter}`);

  // NOT "one receipt per key": (tenant_id, idempotency_key) is the table's PRIMARY KEY, so that
  // equality is guaranteed by the schema and could never fail — a tautology dressed as a proof.
  // The load-bearing invariant is a BUSINESS one: a source record's identity (tenant + system +
  // type + external id) must exist exactly once no matter how many commands, replays, concurrent
  // duplicates and recoveries produced it, and one master must never hold two rows of the same
  // golden version. Both can go red, and together they are what "no duplicate business result"
  // actually means.
  const duplicateSourceIdentities = count(
    "SELECT count(*) FROM (SELECT tenant_id, source_system, source_entity_type, external_id FROM mdm_data.source_record "
    + "GROUP BY 1,2,3,4 HAVING count(*) > 1) d");
  record(globalScenario, "no-duplicate-source-identity", duplicateSourceIdentities === 0,
    `бизнес-идентичностей исходных записей с дублем: ${duplicateSourceIdentities}`);
  const duplicateGoldenVersions = count(
    "SELECT count(*) FROM (SELECT tenant_id, master_entity_id, version FROM mdm_data.golden_record_version "
    + "GROUP BY 1,2,3 HAVING count(*) > 1) d");
  record(globalScenario, "no-duplicate-golden-version", duplicateGoldenVersions === 0,
    `дублирующихся версий golden-записи: ${duplicateGoldenVersions}`);

  // Equal-argument commands issued under DIFFERENT keys are a legitimate product behaviour: the
  // worker recalculates a golden record both when a source record arrives and when membership
  // changes, and idem_hash deliberately excludes request/correlation ids, so those two calls hash
  // alike. This is recorded as an observation with its composition, not asserted as a defect —
  // treating it as one would forbid recalculation altogether.
  const equalHashGroups = count(
    "SELECT count(*) FROM (SELECT tenant_id, command_type, request_hash FROM mdm_delivery.command_receipt GROUP BY 1,2,3 HAVING count(*) > 1) d");
  const equalHashByType = psql(
    `SELECT command_type, count(*) FROM (
       SELECT tenant_id, command_type, request_hash FROM mdm_delivery.command_receipt GROUP BY 1,2,3 HAVING count(*) > 1) d
     GROUP BY 1 ORDER BY 2 DESC`, { env }).out;
  globalScenario.observation = {
    equalArgumentDifferentKeyGroups: equalHashGroups,
    byCommandType: equalHashByType.split("\n").filter(Boolean).map((line) => {
      const [type, n] = line.split("|");
      return { commandType: type, groups: Number(n) };
    }),
    note: "равные аргументы под РАЗНЫМИ ключами — штатное поведение воркера (пересчёт golden при приходе записи и при изменении членства); контракт идемпотентности привязан к ключу",
  };
  process.stdout.write(`    [NOTE] равных по аргументам групп под разными ключами: ${equalHashGroups} (${globalScenario.observation.byCommandType.slice(0, 3).map((o) => `${o.commandType}=${o.groups}`).join(", ")})\n`);

  const allChecks = scenarios.flatMap((s) => s.checks);
  const passed = allChecks.every((c) => c.passed);
  const evidence = { verdict: passed ? "PASS" : "FAIL", scenarios, findings, deadlocks: { before: deadlocksBefore, after: deadlocksAfter } };
  const path = writeEvidence("concurrency", evidence);
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`CONCURRENCY: ${passed ? "PASS" : "FAIL"} — ${allChecks.filter((c) => c.passed).length}/${allChecks.length} проверок в ${scenarios.length} сценариях\n`);
  process.exitCode = passed ? 0 : 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[concurrency] ERROR: ${error.message}\n${error.stack}\n`);
  process.exitCode = 1;
}
