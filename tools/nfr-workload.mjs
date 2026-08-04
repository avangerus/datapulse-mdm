// P2-I5 (macro outcome A/B) — mixed production-path workload, sustained soak, and the independent
// reconciliation that decides whether the run is honest.
//
// The journey driven here is the real one, end to end, with no test-only shortcut:
//   ingestion (single + atomic batch) -> matching/golden (asynchronous worker) -> stewardship reads
//   and commands -> SoD publication -> delivery snapshot -> download -> ACK.
//
// Three properties separate this from a load script that always goes green:
//   1. every request is classified into an operation class with an a-priori budget, and business
//      rejections are counted apart from infrastructure errors, so neither "everything was rejected"
//      nor "5xx counted as traffic" can look like success;
//   2. after the load stops, the asynchronous pipeline must CONVERGE inside the profile's window,
//      and the convergence is read from the database, not from the (deliberately lagging) gauge;
//   3. what the workload claims it did is reconciled against an independent database inventory —
//      command receipts, audit events and outbox events must all move consistently with it.
//
//   node tools/nfr-workload.mjs load     # warmup + measured load phase
//   node tools/nfr-workload.mjs soak     # warmup + long sustained phase (release-only)
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  BUDGETS, ERROR_BUDGET, RESOURCE_BUDGETS, ROOT, WORKLOAD, profileSummary,
} from "./nfr/profile.mjs";
import {
  IDENTITIES, api, clientToken, loadEnv, metricSum, passwordToken, poll, psql, psqlValue,
  scrapeMetrics, sleep,
} from "./nfr/stack.mjs";
import { LatencyRecorder, ResourceSampler, compareToBudgets, writeEvidence } from "./nfr/measure.mjs";
import { checksumOf } from "./nfr/fixture-model.mjs";

const MODE = process.argv[2] ?? "load";
const env = loadEnv();
const PUBLISHED_TARGET = Number(process.env.NFR_PUBLISH_COUNT ?? 12);

// Per-run nonce woven into the BUSINESS codes the generator emits. Without it every run replays the
// same blocking keys, the matching engine correctly clusters them together, and the corpus grows a
// handful of ever-larger clusters until the model's maxClusterSize guard refuses them — which
// measures the generator's data shape, not the product's capacity.
const RUN_NONCE = randomUUID().slice(0, 8);

function stamp(message) { process.stdout.write(`[workload] ${message}\n`); }

// The certification realm follows the production-like 1800s access-token lifetime, while the
// soak itself is warmup + 1800s. A string token held for the whole run would therefore turn the
// final minute into a fake 401 workload and create new HTTP metric series for status=401. Keep one
// refresh in flight when several clients cross the expiry boundary together; every API call still
// travels through the real Keycloak token endpoint and the real bearer-auth path.
function refreshingToken(factory) {
  let current = null;
  let refresh = null;
  const usable = (token) => {
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      return Number.isFinite(payload.exp) && Date.now() / 1000 < payload.exp - 60;
    } catch {
      return false;
    }
  };
  return async () => {
    if (current && usable(current)) return current;
    if (!refresh) {
      refresh = Promise.resolve(factory()).then((token) => {
        current = token;
        return token;
      }).finally(() => { refresh = null; });
    }
    return refresh;
  };
}

// ---------------------------------------------------------------------------------------------
// Discovery: the workload runs against whatever corpus is actually present, so it can never
// silently "work" on an empty database.
// ---------------------------------------------------------------------------------------------
async function catalogue(token) {
  const items = [];
  let pageToken = null;
  do {
    const query = `?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ""}`;
    const r = await api("GET", `/models${query}`, token);
    if (r.status !== 200) throw new Error(`GET /models -> ${r.status}`);
    items.push(...(r.body?.items ?? []));
    pageToken = r.body?.nextPageToken ?? null;
  } while (pageToken);
  return items.filter((m) => m.status === "published");
}

function largestEntityTypes(limit) {
  const rows = psql("SELECT entity_type, count(*) FROM mdm_data.master_entity GROUP BY 1 ORDER BY 2 DESC LIMIT " + limit, { env });
  return rows.out.split("\n").filter(Boolean).map((line) => {
    const [entityType, count] = line.split("|");
    return { entityType, masters: Number(count) };
  });
}

// ---------------------------------------------------------------------------------------------
// Setup: publish a handful of golden records through the REAL SoD flow so the delivery contour has
// something to project. Author and approver are different identities on purpose — a self-approval
// attempt is issued first and MUST be rejected, which is what proves the flow is real.
// ---------------------------------------------------------------------------------------------
async function publishSome(tokens, entityType, count) {
  const list = await api("GET", `/entities/${entityType}?pageSize=${count}`, tokens.reviewer);
  const items = list.body?.items ?? [];
  const published = [];
  let sodRejections = 0;
  for (const item of items.slice(0, count)) {
    const current = await api("GET", `/entities/${entityType}/${item.entityId}`, tokens.reviewer);
    if (current.status !== 200) continue;
    if (current.body?.lifecycleState === "published") { published.push(item.entityId); continue; }
    const titleAttribute = Object.keys(current.body?.payload ?? {})[0];
    if (!titleAttribute) continue;
    const cr = await api("POST", `/entities/${item.entityId}/change-requests`, tokens.executor, {
      body: {
        baseVersion: current.body.version,
        reason: "P2-I5 certification: подготовка публикации для delivery-контура",
        changes: [{ op: "replace", path: `/${titleAttribute}`, value: `${current.body.payload[titleAttribute]} (эталон)` }],
      },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (cr.status !== 202) continue;
    const crId = cr.body.commandId;
    await api("POST", `/change-requests/${crId}/submit`, tokens.executor, { idempotencyKey: randomUUID(), correlationId: randomUUID() });
    const selfApprove = await api("POST", `/change-requests/${crId}/approve`, tokens.executor, {
      body: { reason: "self-approval — обязана быть отклонена" }, idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (selfApprove.status < 400) throw new Error(`SoD breach: автор смог одобрить собственную заявку (${selfApprove.status})`);
    sodRejections += 1;
    const approve = await api("POST", `/change-requests/${crId}/approve`, tokens.reviewer, {
      body: { reason: "независимое подтверждение" }, idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (approve.status !== 202) continue;
    const publish = await api("POST", `/change-requests/${crId}/publish`, tokens.reviewer, { idempotencyKey: randomUUID(), correlationId: randomUUID() });
    if (publish.status === 202) published.push(item.entityId);
  }
  return { published, sodRejections };
}

async function ensureDelivery(tokens, entityType) {
  const consumerToken = await tokens.consumerA();
  const claims = JSON.parse(Buffer.from(consumerToken.split(".")[1], "base64url").toString("utf8"));
  const list = await api("GET", "/delivery/consumers", tokens.admin);
  let consumerId = (list.body ?? []).find((c) => c.iss === claims.iss && c.sub === claims.sub)?.consumerId;
  if (!consumerId) {
    const created = await api("POST", "/delivery/consumers", tokens.admin, {
      body: { iss: claims.iss, sub: claims.sub, azp: claims.azp, displayName: "P2-I5 certification consumer A" },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (created.status !== 202) throw new Error(`register consumer -> ${created.status}: ${created.text.slice(0, 200)}`);
    consumerId = created.body.commandId;
  }
  const mine = await api("GET", "/delivery/subscriptions", tokens.consumerA);
  let subscriptionId = (mine.body ?? []).find((s) => s.entityType === entityType && s.active !== false)?.subscriptionId;
  if (!subscriptionId) {
    // fieldAllowlist is mandatory by contract — a subscription always states exactly which
    // projected fields the consumer receives.
    const raw = psqlValue(
      `SELECT string_agg(a.value->>'name', ',') FROM mdm_control.model_version mv,
         LATERAL jsonb_array_elements(mv.definition->'attributes') a
        WHERE mv.status='published' AND mv.definition->>'entityType'='${entityType}'`,
      { env },
    );
    const fieldAllowlist = raw.split(",").filter(Boolean).slice(0, 3).map((n) => `/${n}`);
    const created = await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, tokens.admin, {
      body: { entityType, targetFreshnessSeconds: 3600, fieldAllowlist },
      idempotencyKey: randomUUID(), correlationId: randomUUID(),
    });
    if (created.status !== 202) throw new Error(`register subscription -> ${created.status}: ${created.text.slice(0, 200)}`);
    subscriptionId = created.body.commandId;
  }
  return { consumerId, subscriptionId };
}

// ---------------------------------------------------------------------------------------------
// Client loops. Each returns when the deadline passes; none of them retries a failure silently —
// every outcome, including a rejection, is recorded.
// ---------------------------------------------------------------------------------------------
function makeClients({ tokens, models, largeTypes, delivery, recorder, deadline, counters }) {
  const running = () => Date.now() < deadline;
  const pick = (array, index) => array[index % array.length];

  async function measured(operationClass, fn) {
    try {
      const res = await fn();
      recorder.record(operationClass, res.durationMs, res.status);
      return res;
    } catch (error) {
      recorder.record(operationClass, 0, 0, { transportError: true });
      counters.transportErrors.push(String(error.message).slice(0, 120));
      return null;
    }
  }

  const clients = [];

  // Keep each client on its declared cadence: the interval is a target PERIOD, not a delay added on
  // top of the work, so a slow response eats into the idle time instead of silently reducing the
  // offered load (which would flatter the result).
  async function pace(startedAt, intervalMs) {
    const remaining = intervalMs - (Date.now() - startedAt);
    if (remaining > 0) await sleep(Math.min(remaining, Math.max(0, deadline - Date.now())));
  }

  for (let i = 0; i < WORKLOAD.clients.ingest; i += 1) {
    clients.push((async () => {
      let n = 0;
      while (running()) {
        const tick = Date.now();
        const model = pick(largeTypes, i + n);
        const externalId = `nfr-live-${RUN_NONCE}-${i}-${n}`;
        const payload = { legalName: `Нагрузочный контрагент ${i}-${n}`, registryCode: `LOAD-${RUN_NONCE}-${i}-${n}`, region: "Москва" };
        const res = await measured("writeCommand", () => api("POST", "/source-records", tokens.ingest, {
          body: {
            sourceSystem: "crm", sourceEntityType: model.entityType, externalId,
            schemaVersion: 1, payload, checksum: checksumOf(payload),
          },
          idempotencyKey: randomUUID(), correlationId: randomUUID(),
        }));
        if (res?.status === 202) counters.ingestAccepted += 1;
        n += 1;
        await pace(tick, WORKLOAD.ingestIntervalMs);
      }
    })());
  }

  for (let i = 0; i < WORKLOAD.clients.bulkIngest; i += 1) {
    clients.push((async () => {
      let n = 0;
      while (running()) {
        const tick = Date.now();
        const model = pick(largeTypes, i + n);
        const records = Array.from({ length: WORKLOAD.bulkBatchRows }, (_, k) => {
          const payload = { legalName: `Партия ${i}-${n}-${k}`, registryCode: `BULK-${RUN_NONCE}-${i}-${n}-${k}`, region: "Казань" };
          return {
            sourceEntityType: model.entityType,
            externalId: `nfr-bulk-${RUN_NONCE}-${i}-${n}-${k}`,
            schemaVersion: 1, payload, checksum: checksumOf(payload),
          };
        });
        const res = await measured("bulkIngestion", () => api("POST", "/ingestion-batches/load", tokens.ingest, {
          body: { sourceSystem: "erp", records, rejections: [], reason: `P2-I5 нагрузочная партия ${i}-${n}` },
          idempotencyKey: randomUUID(), correlationId: randomUUID(),
        }));
        if (res?.status === 202) counters.bulkAccepted += records.length;
        n += 1;
        await pace(tick, WORKLOAD.bulkIntervalMs);
      }
    })());
  }

  for (let i = 0; i < WORKLOAD.clients.reader; i += 1) {
    clients.push((async () => {
      let n = 0;
      while (running()) {
        const tick = Date.now();
        const type = pick(largeTypes, i + n).entityType;
        const searchTerm = `${(n % 900) + 100}`;
        const list = await measured("readList", () => api("GET", `/entities/${type}?pageSize=50&q=${searchTerm}`, tokens.reviewer));
        const first = list?.body?.items?.[0];
        if (first) {
          await measured("readDetail", () => api("GET", `/entities/${type}/${first.entityId}`, tokens.reviewer));
          await measured("readDetail", () => api("GET", `/entities/${type}/${first.entityId}/sources`, tokens.reviewer));
          await measured("readDetail", () => api("GET", `/entities/${type}/${first.entityId}/lineage`, tokens.reviewer));
        }
        n += 1;
        await pace(tick, WORKLOAD.readerIntervalMs);
      }
    })());
  }

  for (let i = 0; i < WORKLOAD.clients.catalogue; i += 1) {
    clients.push((async () => {
      while (running()) {
        const tick = Date.now();
        await measured("catalogue", () => api("GET", "/models", tokens.reviewer));
        await pace(tick, WORKLOAD.catalogueIntervalMs);
      }
    })());
  }

  for (let i = 0; i < WORKLOAD.clients.steward; i += 1) {
    clients.push((async () => {
      let n = 0;
      while (running()) {
        const tick = Date.now();
        const type = pick(largeTypes, i + n).entityType;
        const list = await measured("readList", () => api("GET", `/entities/${type}?pageSize=20`, tokens.reviewer));
        const target = list?.body?.items?.[(i + n) % Math.max(1, list?.body?.items?.length ?? 1)];
        if (target) {
          const detail = await api("GET", `/entities/${type}/${target.entityId}`, tokens.reviewer);
          const attribute = Object.keys(detail.body?.payload ?? {})[0];
          if (attribute) {
            const set = await measured("writeCommand", () => api("POST", `/entities/${type}/${target.entityId}/overrides`, tokens.reviewer, {
              body: {
                attributePath: `/${attribute}`, value: `Ручное значение ${i}-${n}`,
                // `validUntil` is the contract field; an unknown one is silently dropped and the
                // override would be written without any lifetime at all.
                reason: "P2-I5 нагрузочная stewardship-операция", validUntil: new Date(Date.now() + 600_000).toISOString(),
              },
              idempotencyKey: randomUUID(), correlationId: randomUUID(),
            }));
            if (set?.status === 202) {
              counters.stewardCommands += 1;
              await measured("writeCommand", () => api("POST", `/overrides/${set.body.commandId}/release`, tokens.reviewer, {
                body: { reason: "P2-I5 снятие ручного значения" }, idempotencyKey: randomUUID(), correlationId: randomUUID(),
              }));
            }
          }
        }
        n += 1;
        await pace(tick, WORKLOAD.stewardIntervalMs);
      }
    })());
  }

  if (delivery && WORKLOAD.clients.delivery > 0) {
    clients.push((async () => {
      while (running()) {
        const tick = Date.now();
        const build = await measured("deliveryBuild", () => api("POST", `/delivery/subscriptions/${delivery.subscriptionId}/snapshots`, tokens.consumerA, {
          body: {}, idempotencyKey: randomUUID(), correlationId: randomUUID(),
        }));
        if (build?.status !== 202) { await sleep(2000); continue; }
        const snapshotId = build.body.commandId;
        try {
          const manifest = await poll(`snapshot ${snapshotId} READY`, async () => {
            const m = await api("GET", `/delivery/snapshots/${snapshotId}`, tokens.consumerA);
            return m.status === 200 && m.body?.state === "READY" ? m.body : null;
          }, { timeoutMs: 120_000, intervalMs: 500 });
          for (let part = 1; part <= (manifest.partCount ?? 0); part += 1) {
            await measured("readDetail", () => api("GET", `/delivery/snapshots/${snapshotId}/parts/${part}`, tokens.consumerA));
          }
          const ack = await measured("writeCommand", () => api("POST", `/delivery/snapshots/${snapshotId}/ack`, tokens.consumerA, {
            body: { outcome: "INSTALLED", installedAt: new Date().toISOString() },
            idempotencyKey: randomUUID(), correlationId: randomUUID(),
          }));
          if (ack?.status === 202) counters.deliveryCycles += 1;
        } catch (error) {
          counters.deliveryTimeouts += 1;
        }
        await pace(tick, WORKLOAD.deliveryIntervalMs);
      }
    })());
  }

  return clients;
}

// ---------------------------------------------------------------------------------------------
// Independent inventory: what the DATABASE says happened, regardless of what the workload claims.
// ---------------------------------------------------------------------------------------------
function inventory() {
  const one = (sql) => Number(psqlValue(sql, { env }) || 0);
  return {
    sourceRecordVersions: one("SELECT count(*) FROM mdm_data.source_record_version"),
    ingestionBatches: one("SELECT count(*) FROM mdm_data.ingestion_batch"),
    masterEntities: one("SELECT count(*) FROM mdm_data.master_entity"),
    goldenVersions: one("SELECT count(*) FROM mdm_data.golden_record_version"),
    auditEvents: one("SELECT count(*) FROM mdm_audit.audit_event"),
    outboxEvents: one("SELECT count(*) FROM mdm_delivery.outbox_event"),
    commandReceipts: one("SELECT count(*) FROM mdm_delivery.command_receipt"),
    backlog: one("SELECT coalesce(sum(backlog_count),0) FROM mdm_api.ops_pipeline_backlog()"),
    deadLetters: one("SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE status='dead-lettered'"),
    deliverySnapshots: one("SELECT count(*) FROM mdm_delivery.delivery_snapshot"),
    deliveryAcks: one("SELECT count(*) FROM mdm_delivery.delivery_ack"),
    manualOverrides: one("SELECT count(*) FROM mdm_data.manual_override"),
    // Idempotency is keyed on the KEY, so the meaningful duplication check is "more receipts than
    // distinct keys", not "more than one command with equal arguments" (the worker legitimately
    // recalculates a golden record under different keys with identical arguments).
    receiptKeyDuplicates: one(
      "SELECT count(*) - count(DISTINCT (tenant_id, idempotency_key)) FROM mdm_delivery.command_receipt",
    ),
  };
}

async function waitForConvergence(maxSeconds) {
  const startedAt = Date.now();
  let stable = 0;
  const trace = [];
  while ((Date.now() - startedAt) / 1000 < maxSeconds) {
    const backlog = Number(psqlValue("SELECT coalesce(sum(backlog_count),0) FROM mdm_api.ops_pipeline_backlog()", { env }));
    const oldest = Number(psqlValue("SELECT coalesce(max(oldest_age_seconds),0) FROM mdm_api.ops_pipeline_backlog()", { env }));
    trace.push({ t: Math.round((Date.now() - startedAt) / 1000), backlog, oldestAgeSeconds: Math.round(oldest) });
    if (backlog === 0) {
      stable += 1;
      if (stable >= 3) return { converged: true, seconds: Math.round((Date.now() - startedAt) / 1000), trace };
    } else stable = 0;
    await sleep(3000);
  }
  return { converged: false, seconds: Math.round((Date.now() - startedAt) / 1000), trace };
}

// ---------------------------------------------------------------------------------------------
async function main() {
  const seconds = MODE === "soak" ? WORKLOAD.soakSeconds : WORKLOAD.loadSeconds;
  stamp(`режим ${MODE}: прогрев ${WORKLOAD.warmupSeconds}s, измеряемая фаза ${seconds}s`);

  const tokens = {
    ingest: refreshingToken(() => passwordToken("ingest-user", "INGEST_USER_PASSWORD", env)),
    reviewer: refreshingToken(() => passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD", env)),
    executor: refreshingToken(() => passwordToken("executor-user", "EXECUTOR_USER_PASSWORD", env)),
    admin: refreshingToken(() => clientToken(IDENTITIES.deliveryAdminClientId, "DELIVERY_ADMIN_CLIENT_SECRET", env)),
    consumerA: refreshingToken(() => clientToken(IDENTITIES.consumerAClientId, "CONSUMER_A_CLIENT_SECRET", env)),
  };

  const models = await catalogue(tokens.reviewer);
  if (!models.length) throw new Error("каталог пуст — сначала соберите корпус (node tools/nfr-fixture.mjs build)");
  const largeTypes = largestEntityTypes(3);
  if (!largeTypes.length) throw new Error("в базе нет мастер-записей — сначала соберите корпус");
  stamp(`каталог: ${models.length} опубликованных моделей; крупнейшие типы: ${largeTypes.map((t) => `${t.entityType}=${t.masters}`).join(", ")}`);

  const publication = await publishSome(tokens, largeTypes[0].entityType, PUBLISHED_TARGET);
  stamp(`публикация по SoD: ${publication.published.length} записей, отказов самоодобрения ${publication.sodRejections}`);
  const delivery = await ensureDelivery(tokens, largeTypes[0].entityType);
  stamp(`delivery: consumer=${delivery.consumerId} subscription=${delivery.subscriptionId}`);

  // Warmup is NOT measured: JIT, connection pools and page cache would otherwise be charged to the
  // product as latency it does not have in a running system.
  const warmCounters = emptyCounters();
  const warmRecorder = new LatencyRecorder();
  await Promise.all(makeClients({
    tokens, models, largeTypes, delivery, recorder: warmRecorder, counters: warmCounters,
    deadline: Date.now() + WORKLOAD.warmupSeconds * 1000,
  }));
  stamp(`прогрев завершён: ${warmRecorder.finish().summary().totalRequests} запросов`);

  const before = inventory();
  const sampler = new ResourceSampler(env, { intervalMs: 5000 }).start();
  const recorder = new LatencyRecorder();
  const counters = emptyCounters();
  const deadline = Date.now() + seconds * 1000;
  stamp("измеряемая фаза началась");
  await Promise.all(makeClients({ tokens, models, largeTypes, delivery, recorder, counters, deadline }));
  const summary = recorder.finish().summary();
  stamp(`нагрузка остановлена: ${summary.totalRequests} запросов, ${summary.throughputRps} rps`);

  const convergence = await waitForConvergence(RESOURCE_BUDGETS.maxBacklogDrainSeconds);
  await sampler.stop();
  const after = inventory();
  const resources = sampler.analyse(RESOURCE_BUDGETS);

  const delta = {};
  for (const key of Object.keys(before)) delta[key] = after[key] - before[key];

  const findings = [
    ...compareToBudgets(summary, BUDGETS, ERROR_BUDGET),
    ...resources.findings,
  ];
  if (!convergence.converged) {
    findings.push({ kind: "backlog-not-converged", detail: `backlog не сошёлся за ${convergence.seconds}s`, budgetSeconds: RESOURCE_BUDGETS.maxBacklogDrainSeconds });
  }
  if (delta.deadLetters > 0) findings.push({ kind: "dead-letters", detail: `${delta.deadLetters} событий ушло в dead-letter` });
  if (after.receiptKeyDuplicates > 0) findings.push({ kind: "duplicate-receipts", detail: `${after.receiptKeyDuplicates} расписок сверх числа различных ключей идемпотентности` });

  // Reconciliation: the workload's own accounting must be consistent with the database. A run that
  // reports thousands of accepted commands while the database moved by a handful is not a load test.
  // A mixed-workload run that produced no writes has not exercised the journey it claims to
  // certify, however good its read latencies look.
  const expectedRecords = counters.ingestAccepted + counters.bulkAccepted;
  if (expectedRecords === 0) findings.push({ kind: "no-writes", detail: "измеряемая фаза не приняла ни одной записи — сквозной journey не выполнялся" });
  if (counters.stewardCommands === 0) findings.push({ kind: "no-steward-commands", detail: "измеряемая фаза не выполнила ни одной stewardship-команды" });
  if (counters.deliveryCycles === 0) findings.push({ kind: "no-delivery-cycles", detail: "измеряемая фаза не завершила ни одного цикла доставки" });
  const reconciliation = {
    claimedRecords: expectedRecords,
    observedSourceRecordVersionDelta: delta.sourceRecordVersions,
    recordsAccountedFor: delta.sourceRecordVersions >= expectedRecords,
    claimedStewardCommands: counters.stewardCommands,
    observedOverrideDelta: delta.manualOverrides,
    claimedDeliveryCycles: counters.deliveryCycles,
    observedSnapshotDelta: delta.deliverySnapshots,
    observedAckDelta: delta.deliveryAcks,
    auditDelta: delta.auditEvents,
    outboxDelta: delta.outboxEvents,
    receiptDelta: delta.commandReceipts,
  };
  if (!reconciliation.recordsAccountedFor) {
    findings.push({ kind: "inventory-mismatch", detail: `принято ${expectedRecords} записей, в базе прибавилось ${delta.sourceRecordVersions}` });
  }
  if (expectedRecords > 0 && delta.auditEvents <= 0) {
    findings.push({ kind: "audit-gap", detail: "приняты команды, но аудит не вырос" });
  }
  if (counters.deliveryCycles > 0 && delta.deliveryAcks <= 0) {
    findings.push({ kind: "delivery-ack-gap", detail: "ACK приняты по HTTP, но в базе не появились" });
  }

  const verdict = findings.length === 0 ? "PASS" : "FAIL";
  const evidence = {
    verdict, mode: MODE,
    profile: profileSummary(),
    catalogue: { publishedModels: models.length, largeTypes },
    publication: { published: publication.published.length, sodSelfApprovalRejections: publication.sodRejections },
    summary, convergence, resources, before, after, delta, counters, reconciliation, findings,
    samples: sampler.samples,
  };
  const path = writeEvidence(`workload-${MODE}`, evidence);

  process.stdout.write(`\n--- классы операций ---\n`);
  for (const [name, stats] of Object.entries(summary.classes)) {
    const budget = BUDGETS[name];
    process.stdout.write(`  ${name.padEnd(16)} n=${String(stats.count).padStart(6)}  p50=${stats.p50}ms p95=${stats.p95}ms p99=${stats.p99}ms  ok=${stats.ok} reject=${stats.businessReject} infra=${stats.infraError}${budget ? `  (бюджет p95=${budget.p95} p99=${budget.p99})` : ""}\n`);
  }
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`WORKLOAD ${MODE.toUpperCase()}: ${verdict} — ${summary.totalRequests} запросов, ${summary.throughputRps} rps, инфра-ошибок ${summary.totalInfraErrors} (${(summary.infraErrorRate * 100).toFixed(3)}%), findings ${findings.length}\n`);
  process.exitCode = verdict === "PASS" ? 0 : 1;
}

function emptyCounters() {
  return { ingestAccepted: 0, bulkAccepted: 0, stewardCommands: 0, deliveryCycles: 0, deliveryTimeouts: 0, transportErrors: [] };
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[workload] ERROR: ${error.message}\n${error.stack}\n`);
  process.exitCode = 1;
}
