// P2-I5 (macro outcome D, first half) — build the scaled multi-domain corpus that UAT-1 inherits,
// using ONLY real production paths: models are created and published through /models, records are
// loaded through /ingestion-batches/load, and masters/golden records are produced by the real
// matching and golden pipeline. Nothing is inserted into the database behind the product's back —
// otherwise the fixture would prove nothing about the paths a user actually drives.
//
// The corpus is deliberately larger than the server's default model page (50), so the frontend's
// unpaginated catalogue fetch is measured where truncation is observable rather than hypothetical.
//
//   node tools/nfr-fixture.mjs build     # publish models, ingest records, wait for the pipeline
//   node tools/nfr-fixture.mjs verify    # independent inventory: what actually exists now
//
// `build` is idempotent: every command carries a deterministic idempotency key derived from the
// corpus seed, so an interrupted build can be resumed without producing a second corpus.
import { randomUUID } from "node:crypto";
import { FIXTURE, RESOURCE_BUDGETS, totalModels, totalFixtureRecords } from "./nfr/profile.mjs";
import { api, loadEnv, log, passwordToken, poll, psql, psqlValue, scrapeMetrics, sleep, metricSum } from "./nfr/stack.mjs";
import { checksumOf, detUuid, planCorpus, planRecords } from "./nfr/fixture-model.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const MODE = process.argv[2] ?? "build";
const LOAD_CHUNK = 500; // server-enforced maximum records per atomic batch load

const plan = planCorpus(FIXTURE);
const env = loadEnv();

function stamp(message) { process.stdout.write(`[fixture] ${message}\n`); }

// GET /models/{id} deliberately serves only PUBLISHED models (a draft is not a readable model), so
// the draft lifecycle is driven off the versions endpoint instead of the single-model read.
async function modelVersions(token, modelId) {
  const r = await api("GET", `/models/${modelId}/versions`, token);
  if (r.status !== 200) throw new Error(`versions ${modelId} -> ${r.status}: ${r.text.slice(0, 200)}`);
  return r.body?.items ?? [];
}

async function ensureModel(token, model) {
  let versions = await modelVersions(token, model.modelId);
  if (versions.some((v) => v.status === "published")) return "already-published";

  if (versions.length === 0) {
    const created = await api("POST", "/models", token, {
      body: { modelId: model.modelId, definition: model.definition },
      idempotencyKey: detUuid(`${FIXTURE.seed}:create:${model.modelId}`),
      correlationId: randomUUID(),
    });
    if (created.status !== 202) throw new Error(`create ${model.modelId} -> ${created.status}: ${created.text.slice(0, 300)}`);
    versions = await poll(`model ${model.modelId} draft version`, async () => {
      const items = await modelVersions(token, model.modelId);
      return items.length ? items : null;
    }, { timeoutMs: 60_000, intervalMs: 300 });
  }

  const baseVersion = Math.max(...versions.map((v) => v.version));
  const published = await api("POST", `/models/${model.modelId}/publish`, token, {
    body: { baseVersion, reason: `P2-I5 certification corpus: publish ${model.modelId}` },
    idempotencyKey: detUuid(`${FIXTURE.seed}:publish:${model.modelId}:${baseVersion}`),
    correlationId: randomUUID(),
  });
  if (published.status !== 202) throw new Error(`publish ${model.modelId} -> ${published.status}: ${published.text.slice(0, 300)}`);

  await poll(`model ${model.modelId} published`, async () => {
    const r = await api("GET", `/models/${model.modelId}`, token);
    return r.status === 200 && r.body?.status === "published" ? true : null;
  }, { timeoutMs: 60_000, intervalMs: 300 });
  return "published";
}

async function loadRecords(token, model, records) {
  let loaded = 0;
  for (let offset = 0; offset < records.length; offset += LOAD_CHUNK) {
    const chunk = records.slice(offset, offset + LOAD_CHUNK);
    // Each chunk is a single source system so the batch's provenance is honest; the corpus mixes
    // systems ACROSS chunks, which is what makes survivorship and provenance non-trivial.
    for (const system of ["crm", "erp"]) {
      const forSystem = chunk.filter((r) => r.sourceSystem === system);
      if (!forSystem.length) continue;
      const body = {
        sourceSystem: system,
        records: forSystem.map((r) => ({
          sourceEntityType: model.entityType,
          externalId: r.externalId,
          schemaVersion: 1,
          payload: r.payload,
          checksum: checksumOf(r.payload),
        })),
        rejections: [],
        reason: `P2-I5 corpus load ${model.entityType} ${system} @${offset}`,
      };
      const res = await api("POST", "/ingestion-batches/load", token, {
        body,
        idempotencyKey: detUuid(`${FIXTURE.seed}:load:${model.entityType}:${system}:${offset}`),
        correlationId: randomUUID(),
      });
      if (res.status !== 202) throw new Error(`load ${model.entityType}/${system}@${offset} -> ${res.status}: ${res.text.slice(0, 300)}`);
      loaded += forSystem.length;
    }
  }
  return loaded;
}

// Wait for the asynchronous pipeline to drain. A drain that does not converge inside the profile's
// hard window is a FINDING, never an extended wait.
// The exported gauge is refreshed on the ops cadence (15 s by default), so it LAGS reality; using
// it as the drain oracle would declare victory before the pipeline had done anything. The oracle
// is therefore the same query the gauge is derived from, read straight from the database, and the
// gauge is compared against it afterwards as an independent truthfulness check.
export function backlogNow() {
  const value = psqlValue("SELECT coalesce(sum(backlog_count),0) FROM mdm_api.ops_pipeline_backlog()", { env });
  return Number(value || 0);
}

async function waitForDrain(label, { maxSeconds = RESOURCE_BUDGETS.maxSeedDrainSeconds } = {}) {
  const startedAt = Date.now();
  let lastBacklog = null;
  let stableTicks = 0;
  const trace = [];
  while ((Date.now() - startedAt) / 1000 < maxSeconds) {
    const backlog = backlogNow();
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    trace.push({ t: elapsed, backlog });
    if (backlog !== lastBacklog) {
      stamp(`${label}: backlog ${backlog} событий (${elapsed}s)`);
      lastBacklog = backlog;
      stableTicks = 0;
    }
    if (backlog === 0) {
      stableTicks += 1;
      if (stableTicks >= 3) {
        // Cross-check: after a settling window the exported gauge must agree with the database.
        await sleep(Math.max(2000, 2 * 15_000));
        const gauge = metricSum(scrapeMetrics({ env }), "datapulse_pipeline_backlog_events");
        return { drained: true, seconds: elapsed, gaugeAfterDrain: gauge, gaugeAgrees: gauge === 0, trace };
      }
    }
    await sleep(2000);
  }
  return { drained: false, seconds: Math.round((Date.now() - startedAt) / 1000), lastBacklog, trace };
}

// Independent inventory straight from the database, bypassing the API that produced the state.
function inventory() {
  const one = (sql) => Number(psqlValue(sql, { env }) || 0);
  return {
    publishedModels: one("SELECT count(DISTINCT model_id) FROM mdm_control.model_version WHERE status='published'"),
    modelVersions: one("SELECT count(*) FROM mdm_control.model_version"),
    sourceRecords: one("SELECT count(*) FROM mdm_data.source_record"),
    sourceRecordVersions: one("SELECT count(*) FROM mdm_data.source_record_version"),
    ingestionBatches: one("SELECT count(*) FROM mdm_data.ingestion_batch"),
    rejections: one("SELECT count(*) FROM mdm_data.source_record_rejection"),
    masterEntities: one("SELECT count(*) FROM mdm_data.master_entity"),
    memberships: one("SELECT count(*) FROM mdm_data.entity_membership WHERE removed_at IS NULL"),
    goldenVersions: one("SELECT count(*) FROM mdm_data.golden_record_version"),
    goldenMasters: one("SELECT count(DISTINCT master_entity_id) FROM mdm_data.golden_record_version"),
    matchCases: one("SELECT count(*) FROM mdm_data.match_case"),
    matchCasesOpen: one("SELECT count(*) FROM mdm_data.match_case WHERE status='pending'"),
    auditEvents: one("SELECT count(*) FROM mdm_audit.audit_event"),
    outboxEvents: one("SELECT count(*) FROM mdm_delivery.outbox_event"),
    outboxBacklog: one("SELECT coalesce(sum(backlog_count),0) FROM mdm_api.ops_pipeline_backlog()"),
    deliveryAttempts: one("SELECT count(*) FROM mdm_delivery.delivery_attempt"),
    commandReceipts: one("SELECT count(*) FROM mdm_delivery.command_receipt"),
    entityTypes: one("SELECT count(DISTINCT entity_type) FROM mdm_data.master_entity"),
    distinctDomains: one("SELECT count(DISTINCT definition->>'domain') FROM mdm_control.model_version WHERE status='published'"),
  };
}

function perTypeInventory() {
  const rows = psql(
    "SELECT me.entity_type, count(DISTINCT me.id), count(DISTINCT grv.master_entity_id) " +
    "FROM mdm_data.master_entity me LEFT JOIN mdm_data.golden_record_version grv ON grv.master_entity_id = me.id " +
    "GROUP BY me.entity_type ORDER BY 2 DESC",
    { env },
  );
  return rows.out.split("\n").filter(Boolean).map((line) => {
    const [entityType, masters, golden] = line.split("|");
    return { entityType, masters: Number(masters), goldenMasters: Number(golden) };
  });
}

async function build() {
  stamp(`corpus plan: ${totalModels()} моделей в ${FIXTURE.domains} доменах, ${totalFixtureRecords()} записей (seed ${FIXTURE.seed})`);
  const token = await passwordToken("ingest-user", "INGEST_USER_PASSWORD", env);

  const t0 = Date.now();
  let publishedNow = 0;
  for (const model of plan) {
    const outcome = await ensureModel(token, model);
    if (outcome === "published") publishedNow += 1;
  }
  const modelSeconds = Math.round((Date.now() - t0) / 1000);
  stamp(`models ready: ${plan.length} (опубликовано в этом прогоне: ${publishedNow}) за ${modelSeconds}s`);

  const t1 = Date.now();
  let submitted = 0;
  for (const model of plan) {
    const records = planRecords(model, model.recordCount);
    submitted += await loadRecords(token, model, records);
    if (model.large) stamp(`ingested ${model.entityType}: ${records.length} записей`);
  }
  const ingestSeconds = Math.round((Date.now() - t1) / 1000);
  stamp(`submitted ${submitted} записей за ${ingestSeconds}s (${(submitted / Math.max(1, ingestSeconds)).toFixed(1)} rec/s на приём)`);

  const drain = await waitForDrain("pipeline drain");
  const inv = inventory();
  const perType = perTypeInventory();

  const evidence = {
    verdict: drain.drained ? "PASS" : "FAIL",
    profileSeed: FIXTURE.seed,
    plan: { models: plan.length, plannedRecords: totalFixtureRecords(), largeTypes: plan.filter((m) => m.large).map((m) => m.entityType) },
    timings: { modelSeconds, ingestSeconds, drainSeconds: drain.seconds, submittedRecords: submitted },
    drain,
    inventory: inv,
    perType,
  };
  const path = writeEvidence("fixture-build", evidence);
  stamp(`inventory: ${JSON.stringify(inv)}`);
  stamp(`evidence: ${path}`);
  if (!drain.drained) {
    process.stderr.write(`[fixture] FAIL: backlog не сошёлся за ${drain.seconds}s (последнее значение ${drain.lastBacklog})\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`FIXTURE BUILD: PASS — ${inv.publishedModels} моделей, ${inv.masterEntities} мастеров, ${inv.goldenMasters} с golden record, ${inv.matchCases} дублей в очереди\n`);
}

function verify() {
  const inv = inventory();
  const perType = perTypeInventory();
  const checks = [];
  const add = (name, passed, detail) => {
    checks.push({ name, passed, detail });
    process.stdout.write(`  ${passed ? "[OK]  " : "[FAIL]"} ${name} — ${detail}\n`);
  };

  add("models-published", inv.publishedModels === totalModels(), `${inv.publishedModels} из ${totalModels()}`);
  add("catalogue-exceeds-server-page", inv.publishedModels > 50, `${inv.publishedModels} моделей против серверной страницы 50`);
  add("domains", inv.distinctDomains === FIXTURE.domains, `${inv.distinctDomains} доменов`);
  add("source-records", inv.sourceRecordVersions >= totalFixtureRecords(), `${inv.sourceRecordVersions} версий исходных записей`);
  add("masters-created", inv.masterEntities > 0, `${inv.masterEntities} мастеров в ${inv.entityTypes} типах`);
  add("golden-calculated", inv.goldenMasters > 0 && inv.goldenMasters === inv.masterEntities,
    `${inv.goldenMasters} мастеров с golden record из ${inv.masterEntities}`);
  add("duplicate-queue-non-empty", inv.matchCases > 0, `${inv.matchCases} match case (${inv.matchCasesOpen} открытых)`);
  add("merges-happened", inv.memberships > inv.masterEntities, `${inv.memberships} членств против ${inv.masterEntities} мастеров`);
  add("outbox-drained", inv.outboxBacklog === 0, `backlog ${inv.outboxBacklog} из ${inv.outboxEvents} outbox-событий`);
  add("audit-non-empty", inv.auditEvents > 0, `${inv.auditEvents} записей аудита`);

  const evidence = { verdict: checks.every((c) => c.passed) ? "PASS" : "FAIL", inventory: inv, perType, checks };
  const path = writeEvidence("fixture-verify", evidence);
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`FIXTURE VERIFY: ${evidence.verdict} — ${checks.filter((c) => c.passed).length}/${checks.length}\n`);
  process.exitCode = evidence.verdict === "PASS" ? 0 : 1;
}

try {
  if (MODE === "build") await build();
  else if (MODE === "verify") verify();
  else {
    process.stdout.write("usage: node tools/nfr-fixture.mjs <build|verify>\n");
    process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`[fixture] ERROR: ${error.message}\n`);
  process.exitCode = 1;
}
