// P2-I5 — certification profile P2-I5-CP-1: the SINGLE source of truth for every number the
// release NFR & security certification asserts against.
//
// Why this file exists at all: a load result is meaningless unless the conditions that produced
// it are pinned and reproducible, and unless the budgets were chosen BEFORE the measurement. So
// every knob (stack shape, resource limits, concurrency, durations, corpus size) and every
// a-priori budget lives here, is stamped into every evidence artifact, and is printed in every
// report. A suite that misses a budget records a FINDING; nothing in the harness may quietly
// re-baseline a budget to make a run green.
//
// Scope of the claim these numbers support: exactly this hardware class, exactly this profile.
// Nothing here licenses extrapolation to other hardware, larger corpora, HA topologies, or a
// delivery envelope beyond the one P3-I3 already certified (100 000 projected records).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..", "..");

// ---------------------------------------------------------------------------------------------
// Stack identity. A unique compose project name is the ONLY thing that keeps a destructive
// certification run away from the owner's live staging stack, so it is a constant, never derived
// from the environment, and every teardown is scoped by it.
// ---------------------------------------------------------------------------------------------
export const PROJECT = "datapulse-nfr";
export const WEB_PORT = Number(process.env.NFR_WEB_PORT ?? 28090);
export const KEYCLOAK_PORT = Number(process.env.NFR_KEYCLOAK_PORT ?? 28091);
export const API_BASE = `http://localhost:${WEB_PORT}/api/v1`;
export const ACTUATOR_BASE = `http://localhost:${WEB_PORT}/actuator`;
export const ISSUER = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse`;
export const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;

// Secrets and rendered identity live OUTSIDE the working tree (the supply-chain gate refuses any
// in-tree file that looks like it holds a secret) and are independent of the staging set, so a
// certification run can never invalidate the credentials the live staging stack is using.
export const ENV_FILE = process.env.DATAPULSE_NFR_ENV ?? join(homedir(), ".datapulse", "nfr.env");
export const REALM_DIR = join(ROOT, "deploy", "staging", ".rendered-nfr", "keycloak-import");
export const EVIDENCE_DIR = process.env.DATAPULSE_NFR_EVIDENCE ?? join(homedir(), ".datapulse", "nfr-evidence");

// ---------------------------------------------------------------------------------------------
// Measurement budget: container limits. Deliberately far below what the host could give, so the
// certified envelope is a property of the product on a modest single host rather than of this
// workstation. Reversible internal decision (frozen decision 9 leaves it to the team).
// ---------------------------------------------------------------------------------------------
export const LIMITS = {
  appCpus: process.env.NFR_APP_CPUS ?? "4.0",
  appMemory: process.env.NFR_APP_MEMORY ?? "4g",
  dbCpus: process.env.NFR_DB_CPUS ?? "4.0",
  dbMemory: process.env.NFR_DB_MEMORY ?? "4g",
};

// Runtime knobs the stack is measured AT. Throughput of the asynchronous pipeline is bounded by
// batchSize/pollIntervalMs by construction, so the certified throughput is always stated together
// with these values — a different cadence is a different certification.
export const RUNTIME = {
  pipelinePollIntervalMs: Number(process.env.NFR_PIPELINE_POLL_INTERVAL_MS ?? 1000),
  pipelineBatchSize: Number(process.env.NFR_PIPELINE_BATCH_SIZE ?? 25),
  dbPoolSize: Number(process.env.NFR_DB_POOL_SIZE ?? 8),
  dbWorkerPoolSize: Number(process.env.NFR_DB_WORKER_POOL_SIZE ?? 4),
};

// Seeding-only cadence. Building the scaled corpus is SETUP, not measurement: it may use a faster
// drain so a release-only suite finishes in a sane time. Every measured phase runs at RUNTIME.
export const SEED_RUNTIME = {
  pipelinePollIntervalMs: Number(process.env.NFR_SEED_POLL_INTERVAL_MS ?? 250),
  pipelineBatchSize: Number(process.env.NFR_SEED_BATCH_SIZE ?? 250),
};

// ---------------------------------------------------------------------------------------------
// A-priori latency/error budgets per operation class, in milliseconds, measured at the HTTP edge
// from a generator on the same host (so they include nginx + JVM + PostgreSQL, and exclude WAN).
// These are ENGINEERING budgets used to detect regressions and saturation cliffs. They are NOT a
// public SLA: the only availability/latency commitments of v0.1 are the P2-I4 SLOs, unchanged.
// ---------------------------------------------------------------------------------------------
export const BUDGETS = {
  catalogue: { p95: 400, p99: 1200, label: "GET /models (весь каталог моделей)" },
  readList: { p95: 600, p99: 1800, label: "GET /entities/{type} (список с поиском/страницей)" },
  readDetail: { p95: 500, p99: 1500, label: "GET golden record + sources + lineage" },
  writeCommand: { p95: 900, p99: 2500, label: "единичная мутация (ingest/steward command)" },
  bulkIngestion: { p95: 6000, p99: 12000, label: "атомарная загрузка партии" },
  deliveryBuild: { p95: 800, p99: 2000, label: "POST snapshot build (202 accepted)" },
};

export const ERROR_BUDGET = {
  // Infrastructure failures only: 5xx and transport errors. A business 4xx (validation, SoD
  // denial, idempotency conflict) is a CORRECT product answer and is never counted as an error —
  // counting it would let a run go green by rejecting everything.
  maxInfraErrorRate: 0.001,
};

export const RESOURCE_BUDGETS = {
  // Soak leak detector: settled heap at the end must not exceed the post-warmup settled heap by
  // more than this fraction. Compared after an explicit GC-settling window, not on a raw sample.
  maxHeapGrowthFraction: 0.15,
  // The pipeline must drain: backlog age has to come back under the P2-I4 SLO after load stops.
  backlogConvergenceSloSeconds: 600,
  // Hard stop for a MEASURED drain window; exceeding it is a finding, never an extended wait.
  maxBacklogDrainSeconds: Number(process.env.NFR_MAX_DRAIN_SECONDS ?? 1800),
  // Seeding the corpus is setup, not measurement, and it deliberately submits far more work than
  // any measured phase does, so it gets its own (much larger) window. A seed drain that exceeds
  // even this is still a finding — it is just not the same finding as a measured drain miss.
  maxSeedDrainSeconds: Number(process.env.NFR_MAX_SEED_DRAIN_SECONDS ?? 9000),
  // Container memory headroom: an OOMKill or a sustained >95% of the memory limit is a finding.
  maxMemoryUtilisation: 0.95,
  // Metric cardinality after warmup: the exported series set must be essentially stable. Growth
  // here means an unbounded label value, which breaks monitoring before it breaks the product.
  maxSeriesGrowthFraction: 0.1,
};

// ---------------------------------------------------------------------------------------------
// Mixed workload shape. Concurrency is stated as simultaneous logical clients per class; the
// journey each class drives is a REAL production path (no test-only shortcut, no direct DB write).
// ---------------------------------------------------------------------------------------------
export const WORKLOAD = {
  warmupSeconds: Number(process.env.NFR_WARMUP_SECONDS ?? 60),
  loadSeconds: Number(process.env.NFR_LOAD_SECONDS ?? 600),
  soakSeconds: Number(process.env.NFR_SOAK_SECONDS ?? 1800),
  clients: {
    ingest: Number(process.env.NFR_CLIENTS_INGEST ?? 2),
    bulkIngest: Number(process.env.NFR_CLIENTS_BULK ?? 1),
    reader: Number(process.env.NFR_CLIENTS_READER ?? 8),
    steward: Number(process.env.NFR_CLIENTS_STEWARD ?? 2),
    catalogue: Number(process.env.NFR_CLIENTS_CATALOGUE ?? 2),
    delivery: Number(process.env.NFR_CLIENTS_DELIVERY ?? 1),
  },
  bulkBatchRows: Number(process.env.NFR_BULK_ROWS ?? 200),
  // PACING. The asynchronous pipeline is a single sequential worker, so its sustainable throughput
  // is bounded by per-event database round trips, NOT by CPU. A "mixed load" that ingests faster
  // than the pipeline can drain does not measure steady-state behaviour — it measures how fast a
  // queue grows, which is what the SEPARATE saturation experiment is for. These intervals keep the
  // measured phase deliberately inside the sustainable envelope; the run reports the resulting
  // utilisation, so the number is never hidden.
  ingestIntervalMs: Number(process.env.NFR_INGEST_INTERVAL_MS ?? 2000),
  bulkIntervalMs: Number(process.env.NFR_BULK_INTERVAL_MS ?? 300_000),
  stewardIntervalMs: Number(process.env.NFR_STEWARD_INTERVAL_MS ?? 5000),
  readerIntervalMs: Number(process.env.NFR_READER_INTERVAL_MS ?? 250),
  catalogueIntervalMs: Number(process.env.NFR_CATALOGUE_INTERVAL_MS ?? 1000),
  deliveryIntervalMs: Number(process.env.NFR_DELIVERY_INTERVAL_MS ?? 30_000),
};

// ---------------------------------------------------------------------------------------------
// Scaled multi-domain corpus for UAT-1. Deliberately larger than the model catalogue page the
// server returns by default (50) so the frontend's unpaginated catalogue fetch is measured on a
// corpus where truncation is observable rather than hypothetical.
// ---------------------------------------------------------------------------------------------
export const FIXTURE = {
  domains: Number(process.env.NFR_FIXTURE_DOMAINS ?? 12),
  typesPerDomain: Number(process.env.NFR_FIXTURE_TYPES_PER_DOMAIN ?? 6),
  // Records are concentrated: a few large types (search/pagination pressure) and a long tail of
  // small ones (catalogue pressure), which is how a real multi-domain tenant actually looks.
  largeTypes: Number(process.env.NFR_FIXTURE_LARGE_TYPES ?? 3),
  recordsPerLargeType: Number(process.env.NFR_FIXTURE_LARGE_RECORDS ?? 8000),
  recordsPerSmallType: Number(process.env.NFR_FIXTURE_SMALL_RECORDS ?? 40),
  seed: process.env.NFR_FIXTURE_SEED ?? "p2i5-cp1",
};

export function totalModels() {
  return FIXTURE.domains * FIXTURE.typesPerDomain;
}

export function totalFixtureRecords() {
  const large = FIXTURE.largeTypes * FIXTURE.recordsPerLargeType;
  const small = (totalModels() - FIXTURE.largeTypes) * FIXTURE.recordsPerSmallType;
  return large + small;
}

// ---------------------------------------------------------------------------------------------
// Browser technical envelope (task D). These are TECHNICAL budgets — freeze/oversize/runaway DOM
// detectors — and explicitly not usability acceptance: whether the selector is understandable at
// this catalogue size is UAT-1's question, not this iteration's.
// ---------------------------------------------------------------------------------------------
export const BROWSER_BUDGETS = {
  initialLoadMs: 8000,
  catalogueRequestMs: 2000,
  typeSwitchMs: 3000,
  listPageMs: 4000,
  maxDomNodes: 15000,
  // A single screen issuing the catalogue request more than this many times is a finding: the
  // read-only ground truth already showed each catalogue consumer fetching independently.
  maxCatalogueRequestsPerScreen: 3,
  maxCatalogueResponseBytes: 2 * 1024 * 1024,
};

// ---------------------------------------------------------------------------------------------
// Host facts. Recorded, not asserted: the certification is honest about running on a workstation
// that also hosts unrelated containers and the owner's live staging stack.
// ---------------------------------------------------------------------------------------------
export const HOST_EXPECTATION = {
  os: "Windows 11 Pro 10.0.26100",
  cpu: "Intel Core i7-13700KF (16 cores / 24 threads)",
  ramGb: 96,
  storage: "NVMe SSD",
  dockerEngine: "29.5.3 (WSL2 backend, overlayfs)",
  note: "неизолированный хост: параллельно работают посторонние контейнеры и живой datapulse-staging",
};

export function profileSummary() {
  return {
    id: "P2-I5-CP-1",
    project: PROJECT,
    ports: { web: WEB_PORT, keycloak: KEYCLOAK_PORT },
    limits: LIMITS,
    runtime: RUNTIME,
    seedRuntime: SEED_RUNTIME,
    workload: WORKLOAD,
    fixture: { ...FIXTURE, models: totalModels(), records: totalFixtureRecords() },
    budgets: BUDGETS,
    errorBudget: ERROR_BUDGET,
    resourceBudgets: RESOURCE_BUDGETS,
    browserBudgets: BROWSER_BUDGETS,
    hostExpectation: HOST_EXPECTATION,
  };
}

// The repo's pinned toolchain, echoed into evidence so a result can be tied to the exact images
// and language runtimes that produced it.
export function pinnedVersions() {
  const path = join(ROOT, "versions.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}
