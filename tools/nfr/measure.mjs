// P2-I5 — measurement primitives shared by every certification suite: latency/error accounting,
// resource sampling, budget comparison and evidence persistence.
//
// Two accounting rules are enforced here rather than left to each suite, because getting them
// wrong is the classic way a load test goes falsely green:
//
//  1. A business rejection (validation 4xx, SoD denial 403, idempotency conflict 409) is a CORRECT
//     product answer, never an error. Counting it as an error would let a run pass by rejecting
//     everything; counting it as a success would hide a run where nothing real happened. It is
//     therefore counted SEPARATELY, and every suite reports how many real effects it produced.
//  2. Latency percentiles are computed over the full recorded sample, not a decayed window, so a
//     late-run degradation cannot be averaged away by early fast samples.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EVIDENCE_DIR, ROOT, profileSummary } from "./profile.mjs";
import { containerOomKilled, containerStatsAsync, metricSum, scrapeMetricsAsync } from "./stack.mjs";

export class LatencyRecorder {
  constructor() {
    this.samples = new Map();      // class -> number[]
    this.counts = new Map();       // class -> {ok, businessReject, infraError, byStatus}
    this.startedAt = Date.now();
    this.endedAt = null;
  }

  record(operationClass, durationMs, status, { transportError = false } = {}) {
    if (!this.samples.has(operationClass)) {
      this.samples.set(operationClass, []);
      this.counts.set(operationClass, { ok: 0, businessReject: 0, infraError: 0, byStatus: {} });
    }
    this.samples.get(operationClass).push(durationMs);
    const c = this.counts.get(operationClass);
    const key = transportError ? "transport" : String(status);
    c.byStatus[key] = (c.byStatus[key] ?? 0) + 1;
    if (transportError || status >= 500) c.infraError += 1;
    else if (status >= 400) c.businessReject += 1;
    else c.ok += 1;
  }

  finish() { this.endedAt = Date.now(); return this; }

  static percentile(sorted, p) {
    if (!sorted.length) return null;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index];
  }

  summary() {
    const classes = {};
    let totalRequests = 0;
    let totalInfraErrors = 0;
    for (const [name, values] of this.samples) {
      const sorted = [...values].sort((a, b) => a - b);
      const c = this.counts.get(name);
      totalRequests += values.length;
      totalInfraErrors += c.infraError;
      classes[name] = {
        count: values.length,
        p50: LatencyRecorder.percentile(sorted, 50),
        p95: LatencyRecorder.percentile(sorted, 95),
        p99: LatencyRecorder.percentile(sorted, 99),
        max: sorted[sorted.length - 1] ?? null,
        ok: c.ok,
        businessReject: c.businessReject,
        infraError: c.infraError,
        byStatus: c.byStatus,
      };
    }
    const durationSeconds = ((this.endedAt ?? Date.now()) - this.startedAt) / 1000;
    return {
      durationSeconds: Math.round(durationSeconds),
      totalRequests,
      totalInfraErrors,
      infraErrorRate: totalRequests ? totalInfraErrors / totalRequests : 0,
      throughputRps: durationSeconds > 0 ? Number((totalRequests / durationSeconds).toFixed(2)) : 0,
      classes,
    };
  }
}

// Compare a summary against the a-priori budgets. Returns FINDINGS, never a mutated budget: a
// suite may not "adjust" a budget to make its own run pass.
export function compareToBudgets(summary, budgets, errorBudget) {
  const findings = [];
  // Iterate the DECLARED budgets, not the measured classes. Iterating what was measured means a
  // class that never ran simply is not evaluated, so a run that exercised no mutations at all
  // would report every budget as met — which is exactly what happened once.
  for (const [name, budget] of Object.entries(budgets)) {
    const stats = summary.classes[name];
    if (!stats || stats.count === 0) {
      findings.push({ kind: "class-not-exercised", operationClass: name, detail: `класс «${budget.label}» не получил ни одного запроса — бюджет не доказан` });
      continue;
    }
    if (stats.p95 > budget.p95) findings.push({ kind: "budget-p95", operationClass: name, budgetMs: budget.p95, measuredMs: stats.p95, detail: budget.label });
    if (stats.p99 > budget.p99) findings.push({ kind: "budget-p99", operationClass: name, budgetMs: budget.p99, measuredMs: stats.p99, detail: budget.label });
  }
  if (summary.infraErrorRate > errorBudget.maxInfraErrorRate) {
    findings.push({
      kind: "error-budget",
      budget: errorBudget.maxInfraErrorRate,
      measured: summary.infraErrorRate,
      detail: `инфраструктурных ошибок ${summary.totalInfraErrors} из ${summary.totalRequests}`,
    });
  }
  return findings;
}

// Periodic sampler of everything that can drift during a long run: JVM heap, GC, DB pool, backlog,
// container CPU/memory. Runs on a timer so a blocked workload cannot silently stop the sampling.
export class ResourceSampler {
  constructor(env, { intervalMs = 5000 } = {}) {
    this.env = env;
    this.intervalMs = intervalMs;
    this.samples = [];
    this.timer = null;
    this.errors = 0;
  }

  // Asynchronous by construction: sampling the stack means running `docker compose exec` and
  // `docker stats`, and doing that synchronously would freeze this process's event loop for a
  // second or two at a time. Every request in flight during such a freeze would be recorded as
  // slow, and the run would report the INSTRUMENT's stalls as the product's latency tail.
  async sampleOnce() {
    if (this.sampling) return;           // never let two samples overlap
    this.sampling = true;
    try {
      const [metrics, stats] = await Promise.all([scrapeMetricsAsync(this.env), containerStatsAsync()]);
      if (!metrics) throw new Error("metrics scrape returned nothing");
      const app = stats.find((s) => s.name.endsWith("-application-1"));
      const db = stats.find((s) => s.name.endsWith("-database-1"));
      this.samples.push({
        t: Date.now(),
        heapUsedBytes: sumHeap(metrics),
        heapCommittedBytes: sumHeapCommitted(metrics),
        gcPauseSecondsTotal: metricSum(metrics, "jvm_gc_pause_seconds_sum"),
        gcPauseCount: metricSum(metrics, "jvm_gc_pause_seconds_count"),
        poolAvailableRuntime: metrics.get('datapulse_db_pool_available{pool="runtime"}') ?? null,
        poolAvailableWorker: metrics.get('datapulse_db_pool_available{pool="worker"}') ?? null,
        poolExhaustedRuntime: metrics.get('datapulse_db_pool_exhausted_total{pool="runtime"}') ?? null,
        poolExhaustedWorker: metrics.get('datapulse_db_pool_exhausted_total{pool="worker"}') ?? null,
        backlogEvents: metricSum(metrics, "datapulse_pipeline_backlog_events"),
        backlogOldestSeconds: maxSeries(metrics, "datapulse_pipeline_backlog_oldest_seconds"),
        deadLetterEvents: metrics.get("datapulse_delivery_dead_letter_events") ?? null,
        dbSizeBytes: metrics.get("datapulse_db_size_bytes") ?? null,
        dependencyUp: {
          database: metrics.get('datapulse_dependency_up{dependency="database"}') ?? null,
          databaseWorker: metrics.get('datapulse_dependency_up{dependency="database-worker"}') ?? null,
          keycloak: metrics.get('datapulse_dependency_up{dependency="keycloak"}') ?? null,
        },
        seriesCount: metrics.size,
        appCpuPercent: app?.cpuPercent ?? null,
        appMemPercent: app?.memPercent ?? null,
        dbCpuPercent: db?.cpuPercent ?? null,
        dbMemPercent: db?.memPercent ?? null,
      });
    } catch (error) {
      this.errors += 1;
      this.samples.push({ t: Date.now(), sampleError: error.message.slice(0, 200) });
    } finally {
      this.sampling = false;
    }
  }

  start() {
    void this.sampleOnce();
    this.timer = setInterval(() => { void this.sampleOnce(); }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.sampleOnce();
    return this;
  }

  // Leak/degradation analysis. "Settled" heap is the MINIMUM observed in a window — that is the
  // post-GC floor, the only heap number that says anything about retention; peak heap just says
  // when GC last ran.
  analyse({ maxHeapGrowthFraction, maxMemoryUtilisation, maxSeriesGrowthFraction = 0.1 }) {
    const valid = this.samples.filter((s) => !s.sampleError && Number.isFinite(s.heapUsedBytes));
    const findings = [];
    if (valid.length < 4) {
      findings.push({ kind: "insufficient-samples", detail: `собрано ${valid.length} валидных сэмплов — тренд не доказуем` });
      return { findings, firstWindow: null, lastWindow: null, samples: this.samples.length };
    }
    const windowSize = Math.max(3, Math.floor(valid.length / 5));
    const firstFloor = Math.min(...valid.slice(0, windowSize).map((s) => s.heapUsedBytes));
    const lastFloor = Math.min(...valid.slice(-windowSize).map((s) => s.heapUsedBytes));
    const growth = firstFloor > 0 ? (lastFloor - firstFloor) / firstFloor : 0;
    if (growth > maxHeapGrowthFraction) {
      findings.push({ kind: "heap-growth", firstFloorBytes: firstFloor, lastFloorBytes: lastFloor, growthFraction: Number(growth.toFixed(4)), budget: maxHeapGrowthFraction });
    }
    const peakAppMem = Math.max(...valid.map((s) => s.appMemPercent ?? 0));
    if (peakAppMem / 100 > maxMemoryUtilisation) {
      findings.push({ kind: "memory-utilisation", peakPercent: peakAppMem, budget: maxMemoryUtilisation * 100 });
    }
    if (containerOomKilled("application")) findings.push({ kind: "oom-killed", service: "application" });
    if (containerOomKilled("database")) findings.push({ kind: "oom-killed", service: "database" });
    // Cardinality: after warmup, the exported series set must be essentially STABLE. Unbounded
    // growth here means a label is carrying an unbounded value (an id, a path, a tenant), which
    // degrades the whole monitoring stack long before it degrades the product.
    const seriesFirst = valid[0].seriesCount;
    const seriesLast = valid[valid.length - 1].seriesCount;
    const seriesGrowth = seriesFirst > 0 ? (seriesLast - seriesFirst) / seriesFirst : 0;
    if (seriesGrowth > maxSeriesGrowthFraction) {
      findings.push({ kind: "metric-cardinality-growth", seriesFirst, seriesLast, growthFraction: Number(seriesGrowth.toFixed(4)), budget: maxSeriesGrowthFraction });
    }
    return {
      findings,
      heapFloorFirstBytes: firstFloor,
      heapFloorLastBytes: lastFloor,
      heapGrowthFraction: Number(growth.toFixed(4)),
      peakAppMemPercent: peakAppMem,
      peakAppCpuPercent: Math.max(...valid.map((s) => s.appCpuPercent ?? 0)),
      peakDbCpuPercent: Math.max(...valid.map((s) => s.dbCpuPercent ?? 0)),
      metricSeriesFirst: seriesFirst,
      metricSeriesLast: seriesLast,
      metricSeriesGrowthFraction: Number(seriesGrowth.toFixed(4)),
      samples: this.samples.length,
      sampleErrors: this.errors,
    };
  }
}

function sumHeap(metrics) {
  let total = 0;
  for (const [key, value] of metrics) if (key.startsWith('jvm_memory_used_bytes{area="heap"')) total += value;
  return total;
}

function sumHeapCommitted(metrics) {
  let total = 0;
  for (const [key, value] of metrics) if (key.startsWith('jvm_memory_committed_bytes{area="heap"')) total += value;
  return total;
}

function maxSeries(metrics, prefix) {
  let best = 0;
  for (const [key, value] of metrics) if (key === prefix || key.startsWith(`${prefix}{`)) best = Math.max(best, value);
  return best;
}

// Every artifact records WHICH BUILD produced it and under WHICH profile. Without that, a report
// claiming "PASS at HEAD" cannot be derived from the files at all: an artifact taken before a
// backend change looks exactly like one taken after it.
export function writeEvidence(name, payload) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(EVIDENCE_DIR, `${name}-${stamp}.json`);
  const provenance = {
    commit: gitOutput(["rev-parse", "HEAD"]),
    worktreeDirty: gitOutput(["status", "--porcelain"]) !== "",
    applicationImageCreated: dockerOutput(["inspect", "-f", "{{.Created}}", "datapulse/mdm:nfr"]),
    applicationStartedAt: dockerOutput(["inspect", "-f", "{{.State.StartedAt}}", "datapulse-nfr-application-1"]),
    recordedAt: new Date().toISOString(),
    profile: profileSummary(),
  };
  writeFileSync(path, JSON.stringify({ provenance, ...payload }, null, 2) + "\n", "utf8");
  return path;
}

function gitOutput(args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
}

function dockerOutput(args) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
}
