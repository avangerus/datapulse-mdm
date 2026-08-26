// PROPOSED replacement for tools/quality-gate.mjs (frozen; requires a manual,
// out-of-band copy by a human alongside the other proposed files).
//
// Identical to the active gate EXCEPT gateHookIntegrity, which asserts the
// ABSOLUTE $CLAUDE_PROJECT_DIR hook commands that proposed/settings.json installs
// (the active gate hard-codes the relative "node .claude/hooks/stop-gate.mjs" and
// would fail the moment the absolute settings.json is installed). It also requires
// the e2e-phase1.mjs / migration-checksum.mjs / verify-invariants.sql protection
// markers that proposed/pre-tool.mjs adds.
//
// Audit-5 adds two more gates on top of that:
//  - gateMandatoryStagesPresent (requirement 4): statically greps the installed
//    tools/full-gate.mjs source and fails unless it actually spawns
//    tools/e2e-phase1.mjs, tools/probe-runner.mjs and tools/probe-concurrency.mjs
//    as real subprocess targets (inside a run/spawnSync/spawn/execFileSync call,
//    not merely mentioned in a comment). This is a tripwire against a future
//    silent removal of a mandatory stage.
//  - gateHookIntegrity is extended (requirement 5) to also require protection
//    markers for tools/probes-v14.sql, tools/probe-runner.mjs and
//    tools/probe-concurrency.mjs in the installed pre-tool.mjs.
//
// Audit-6 adds two more things on top of that:
//  - gateAutomation (requirement 6) now requires ALL SEVEN mandatory CI job
//    markers (policy:, backend:, database:, probes:, containers:,
//    compose-smoke:, e2e:) — the prior version only checked four — plus the
//    exact mandatory run-commands the workflow must invoke: `node
//    tools/quality-gate.mjs`, `node tools/probe-runner.mjs`, `node
//    tools/probe-concurrency.mjs`, `node tools/e2e-phase1.mjs`, and the
//    verify-invariants.sql apply (`-f database/verify-invariants.sql`). A
//    silent CI weakening (job removed, or a job kept but its mandatory
//    command quietly dropped) now fails this gate.
//  - gateMandatoryStagesPresent (requirement 7) is no longer a pure static
//    grep. It still runs the structural spawn-target check from audit-5 (a
//    tripwire against literal deletion of the stage-invoking code), but that
//    alone is no longer treated as proof of execution. The AUTHORITATIVE
//    check is now a RUNTIME RECEIPT: tools/full-gate.mjs stamps a receipt
//    (stage name + its own run id + a timestamp) into a receipts file under
//    the OS temp dir, named by that run id, each time a mandatory stage
//    (probes, probe-concurrency, e2e) actually completes. When this gate is
//    invoked with FULL_GATE_RUN_ID=<runId> in its environment (which
//    tools/full-gate.mjs does exactly once, after all seven of its own stages
//    succeed), it reads that run's receipts file and fails unless every one
//    of the three mandatory stages left a receipt for THAT run id — proving
//    the stages truly executed, not merely that they appear in source text.
//    When invoked WITHOUT a run id (a plain `node tools/quality-gate.mjs`,
//    e.g. from the PostToolUse hook or a human), it can only perform the
//    structural check and says so explicitly; it does not and cannot claim
//    the stages ran.
//
// Audit-7 adds two more things on top of that:
//  - gateHookIntegrity now also requires protection markers for
//    tools/probes-v15.sql and tools/probes-v16.sql (the successors to
//    tools/probes-v14.sql) in the installed pre-tool.mjs.
//  - gateMandatoryStagesPresent's runtime-receipt branch no longer treats mere
//    presence of a {stage, runId, pid, timestamp} entry as proof of
//    execution (that shape is self-attested and forgeable by anything able to
//    write to the OS temp dir). Each receipt must now also carry an
//    HMAC-SHA256 over "<stage>:<runId>" keyed by a per-run secret that
//    tools/full-gate.mjs generates at run start and passes ONLY via the
//    FULL_GATE_RUN_SECRET environment variable (never persisted in the
//    receipts file). This gate fails the mandatory-stage check for any stage
//    whose receipt is missing, unauthenticated, or HMAC-mismatched, and it
//    fails outright if FULL_GATE_RUN_ID is supplied without a matching
//    FULL_GATE_RUN_SECRET. The static structural check (spawnsAsSubprocess)
//    from audit-5 is still required in addition to this — receipts alone,
//    HMAC-valid or not, are never sufficient on their own.
//
// P3-I2-R8 adds one more thing on top of that:
//  - gateNumericBoundaryWired: a structural tripwire proving the mandatory
//    numeric-fidelity corpus is actually wired into the frozen e2e stage.
//    tools/e2e-phase1.mjs (already a mandatory stage in full-gate and CI) must
//    import AND call runNumericBoundaryCorpus from tools/numeric-boundary-corpus.mjs,
//    and both that runner and its golden vectors (tools/numeric-golden-vectors.json)
//    must exist. A silent removal of the corpus call — or of the corpus/vectors —
//    turns this red. gateHookIntegrity additionally requires the pre-tool.mjs
//    protection markers for the corpus and its vectors.
//
// P3-I3-S3a adds on top of R10:
//  - "delivery-upgrade" joins MANDATORY_STAGE_NAMES (HMAC runtime receipt) and
//    tools/delivery-v0030-upgrade.mjs joins requiredSpawnTargets (structural
//    tripwire) — the delivery retention/reclaim populated-upgrade oracle run by
//    full-gate's stageDeliveryUpgrade().
//  - gateHookIntegrity's behavioural deny-matrix additionally requires the
//    installed pre-tool to refuse Bash writes of tools/delivery-v0030-upgrade.mjs
//    (the new frozen oracle) and tools/delivery-reference-consumer.mjs (the
//    reference consumer whose fail-closed verification checks are load-bearing
//    delivery evidence — proven by the S3a mutation battery).
//
// P3-I3-S3a-C4 (external trust root) adds on top of C3:
//  - The full-gate orchestration + child-proof OBSERVER logic is split out of the
//    invoked entrypoint into a separate inner runner (tools/full-gate-runner.mjs).
//    tools/full-gate.mjs becomes a MINIMAL trust root that sha256-pins the runner
//    and spawns it, emitting the canonical acceptance token only on the runner's
//    exit 0. So the four ORCHESTRATION-reading gates (gateMandatoryStagesPresent,
//    gateNumericBoundaryWired, gateChildProofObservation, checkChildProofStage)
//    are retargeted to the RUNNER, while the entrypoint/hook gates (stop-gate runs
//    tools/full-gate.mjs, HOOK_INTEGRITY absolute commands, root existence) stay
//    on the ROOT name. The runner joins gateHookIntegrity's deny-matrix.
//  - gateExternalTrustRoot (EXTERNAL_ROOT) re-derives the runner's actual sha256
//    and asserts the root's pin equals it, that the root reads+hashes+fail-closes
//    +spawns the pinned runner, that ONLY the root emits the canonical token
//    (gated on exit status) and the runner never does. A mutated runner (even one
//    that satisfies every structural regex) changes its sha, so the root's hash
//    check rejects it BEFORE execution — the C4 blind spot is closed.
//
// The proposed files are a SINGLE install unit: settings.json (absolute hook
// commands), pre-tool.mjs (extended protection set), full-gate.mjs (serialize-only
// lock + probes stage + E2E stage + runtime receipts) and this quality-gate.mjs
// (absolute-command HOOK_INTEGRITY + mandatory-stage tripwire + receipt check).
// Copying only a subset leaves HOOK_INTEGRITY or MANDATORY_STAGES red — that is
// the intended tripwire.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { verifyDeliveryUpgradeReceipt } from "./delivery-v0030-upgrade.mjs";
import { verifyBarrierReceipt } from "./delivery-ack-gc-barrier.mjs";
import { verifyAckRecoveryReceipt } from "./delivery-ack-recovery-barrier.mjs";
import { verifyBoundedGcReceipt } from "./delivery-bounded-gc-barrier.mjs";
import { verifyDeliveryV34UpgradeReceipt } from "./delivery-v0034-upgrade.mjs";
import { verifyDeliveryV0040UpgradeReceipt } from "./delivery-v0040-upgrade.mjs";
import { verifyCapacityReceipt } from "./delivery-s3b-capacity.mjs";
import { verifyPresentationS1AcceptanceReceipt } from "./presentation-s1-acceptance.mjs";
import { verifyPresentationS1UpgradeReceipt } from "./presentation-s1-upgrade.mjs";
import { verifyOpsV39UpgradeReceipt } from "./ops-v0039-upgrade.mjs";

const root = resolve(import.meta.dirname, "..");
// P3-I3-S3b/S3c: release mode adds the heavy 100k capacity stage to the mandatory set. A standard run must
// NOT require a capacity receipt it never produced, so "capacity" joins the mandatory stages ONLY here.
const RELEASE = process.env.FULL_GATE_RELEASE === "1";
// P3-I3-S3a-C4: the full-gate orchestration + child-proof OBSERVER logic lives in
// the inner runner, spawned only by the minimal trust-root. Gates that verify the
// ORCHESTRATION/observation source read the RUNNER; the entrypoint/hook gates
// (stop-gate runs tools/full-gate.mjs, HOOK_INTEGRITY absolute commands, root
// existence) stay on the ROOT name. Retargeting the orchestration gates to the
// runner is mandatory: reading the tiny root there would be a false-green (the
// stages/observation are not in it) and leaving them on the root would be a
// false-red (the root legitimately no longer contains that logic).
const ROOT_REL = "tools/full-gate.mjs";
const RUNNER_REL = "tools/full-gate-runner.mjs";
const failures = [];
const pass = [];
const fail = (gate, message) => failures.push(`${gate}: ${message}`);
const ok = (gate) => pass.push(gate);
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const json = (path) => {
  try { return JSON.parse(read(path)); }
  catch (error) { fail("JSON", `${path}: ${error.message}`); return {}; }
};
const walk = (dir) => {
  const absolute = join(root, dir);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = join(absolute, entry.name);
    if (entry.isDirectory() && !["build", "node_modules", ".gradle", ".git"].includes(entry.name)) {
      return walk(relative(root, child));
    }
    return entry.isFile() ? [relative(root, child).replaceAll("\\", "/")] : [];
  });
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// P3-I2-R9: a string-aware comment remover. Structural source checks below (a mandatory spawn target, a
// mandatory corpus call, a protection marker) must be satisfied by real CODE, never by a comment. A naive
// grep is fooled by `// runNumericBoundaryCorpus();` or by leaving a path only in a comment after deleting it
// from PROTECTED_PATHS. This drops `//` line comments and `/* */` block comments while preserving string
// literals (so a `//` inside a URL string is not mistaken for a comment). It is not a full JS parser, but every
// protection marker it must find is a plain string literal that appears before any regex-with-quotes, so a
// later imperfectly-scanned regex cannot hide an earlier real marker.
function stripComments(src) {
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const d = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") { out += d ?? ""; i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; out += c; continue; }
    if (c === "/" && d === "/") { while (i < src.length && src[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && d === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return out;
}

function gateRepositoryShape() {
  const required = [
    "architecture/modules.json", "contracts/openapi/mdm.v1.json",
    "contracts/asyncapi/mdm-events.v1.json", "database/migrations/checksums.json",
    "deploy/compose.yaml", ".github/workflows/quality-gates.yml"
  ];
  required.filter((path) => !existsSync(join(root, path))).forEach((path) => fail("SHAPE", `missing ${path}`));
  if (!failures.some((entry) => entry.startsWith("SHAPE:"))) ok("SHAPE");
}

function gateArchitecture() {
  const policy = json("architecture/modules.json");
  const modules = policy.modules ?? {};
  const ownerByPackage = Object.entries(modules).map(([name, value]) => [value.package, name]);
  for (const [name, module] of Object.entries(modules)) {
    if (!existsSync(join(root, module.path))) fail("ARCH", `${name} path does not exist`);
    const allowed = new Set([name, ...(module.dependsOn ?? [])]);
    const sources = walk(module.path).filter((path) => path.endsWith(".java"));
    for (const source of sources) {
      const text = read(source);
      for (const match of text.matchAll(/^import\s+([\w.]+);/gm)) {
        const imported = match[1];
        const owner = ownerByPackage.find(([prefix]) => imported === prefix || imported.startsWith(`${prefix}.`))?.[1];
        if (owner && !allowed.has(owner)) fail("ARCH", `${source} imports forbidden module ${owner}`);
        if (owner && owner !== name && imported.includes(".internal.")) fail("ARCH", `${source} imports internal package of ${owner}`);
      }
      for (const [capability, needles] of Object.entries(policy.forbiddenOutsideCapability ?? {})) {
        if (!(module.capabilities ?? []).includes(capability)) {
          needles.filter((needle) => text.includes(needle)).forEach((needle) => fail("ARCH", `${source} uses ${needle} without ${capability} capability`));
        }
      }
      (policy.globalForbidden ?? []).filter((needle) => text.includes(needle)).forEach((needle) => fail("ARCH", `${source} uses globally forbidden ${needle}`));
    }
  }
  if (!failures.some((entry) => entry.startsWith("ARCH:"))) ok("ARCH");
}

function gateAtomicMutation() {
  const path = "backend/kernel/src/main/java/io/datapulse/kernel/AtomicMutation.java";
  if (!existsSync(join(root, path))) return fail("ATOMIC", "AtomicMutation is missing");
  const text = read(path);
  ["NonEmptyList<DomainChange>", "NonEmptyList<AuditFact>", "NonEmptyList<OutboxFact>", "ExpectedVersion expectedVersion"]
    .filter((needle) => !text.includes(needle)).forEach((needle) => fail("ATOMIC", `mandatory component removed: ${needle}`));
  const persistence = walk("backend/persistence").filter((path) => path.endsWith(".java")).map(read).join("\n");
  if (!persistence.includes("commit(AtomicMutation")) fail("ATOMIC", "persistence has no atomic commit port");
  if (!failures.some((entry) => entry.startsWith("ATOMIC:"))) ok("ATOMIC");
}

function gateContracts() {
  const api = json("contracts/openapi/mdm.v1.json");
  if (api.openapi !== "3.1.1") fail("CONTRACT", "OpenAPI must be 3.1.1");
  if (!api.components?.securitySchemes?.oidc) fail("CONTRACT", "OIDC security scheme missing");
  for (const [path, item] of Object.entries(api.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      if (!["post", "put", "patch", "delete"].includes(method)) continue;
      const params = operation.parameters ?? [];
      const idempotent = params.some((p) => p.$ref === "#/components/parameters/IdempotencyKey");
      if (!idempotent) fail("CONTRACT", `${method.toUpperCase()} ${path} has no mandatory idempotency key`);
      if (!operation.security?.length) fail("CONTRACT", `${method.toUpperCase()} ${path} has no operation security`);
      if (!operation.responses?.default?.content?.["application/problem+json"]) fail("CONTRACT", `${method.toUpperCase()} ${path} has no Problem response`);
    }
  }
  const events = json("contracts/asyncapi/mdm-events.v1.json");
  if (events.asyncapi !== "3.0.0") fail("CONTRACT", "AsyncAPI must be 3.0.0");
  for (const [name, message] of Object.entries(events.components?.messages ?? {})) {
    if (!/\.v[1-9][0-9]*$/.test(name)) fail("CONTRACT", `unversioned event ${name}`);
    const props = message.payload?.properties ?? {};
    ["eventId", "eventType", "tenantId", "aggregateId", "aggregateVersion", "occurredAt", "correlationId", "causationId", "payload"]
      .filter((field) => !props[field]).forEach((field) => fail("CONTRACT", `${name} missing envelope field ${field}`));
  }
  if (!failures.some((entry) => entry.startsWith("CONTRACT:"))) ok("CONTRACT");
}

function renderGeneratedContracts() {
  const api = json("contracts/openapi/mdm.v1.json");
  const events = json("contracts/asyncapi/mdm-events.v1.json");
  const operations = [];
  for (const [path, item] of Object.entries(api.paths ?? {})) {
    for (const [method, op] of Object.entries(item)) {
      if (op.operationId) operations.push(`  ${JSON.stringify(op.operationId)}: { method: ${JSON.stringify(method.toUpperCase())}, path: ${JSON.stringify(path)} },`);
    }
  }
  const eventNames = Object.keys(events.components?.messages ?? {}).sort().map((name) => JSON.stringify(name)).join(" | ") || "never";
  return `// GENERATED. Changes are overwritten by contracts.\nexport const operations = {\n${operations.sort().join("\n")}\n} as const;\n\nexport type OperationId = keyof typeof operations;\nexport type EventType = ${eventNames};\n`;
}

function gateGenerated() {
  const path = "frontend/src/generated/contracts.ts";
  if (!existsSync(join(root, path))) return fail("GENERATED", `${path} missing`);
  if (read(path) !== renderGeneratedContracts()) fail("GENERATED", "frontend contract projection is stale or hand-edited");
  else ok("GENERATED");
}

function gateConfiguration() {
  const schema = json("contracts/config/entity-model.schema.json");
  if (schema.additionalProperties !== false) fail("CONFIG", "root model schema must reject unknown properties");
  for (const path of walk("contracts/config/examples").filter((file) => file.endsWith(".json"))) {
    const model = json(path);
    if (model.apiVersion !== "datapulse.io/v1") fail("CONFIG", `${path} has an unsupported apiVersion`);
    const attributes = (model.attributes ?? []).map((attribute) => attribute.name);
    const attributeSet = new Set(attributes);
    if (attributeSet.size !== attributes.length || attributes.length === 0) fail("CONFIG", `${path} has empty or duplicate attributes`);
    for (const block of model.matching?.blockingKeys ?? []) {
      block.filter((name) => !attributeSet.has(name)).forEach((name) => fail("CONFIG", `${path} blocking key references unknown ${name}`));
    }
    const features = new Set((model.matching?.features ?? []).map((feature) => feature.id));
    (model.matching?.decision?.conflictFeatures ?? []).filter((name) => !features.has(name)).forEach((name) => fail("CONFIG", `${path} conflict feature references unknown ${name}`));
    if ((model.matching?.decision?.autoMatchAt ?? -Infinity) <= (model.matching?.decision?.reviewAt ?? Infinity)) fail("CONFIG", `${path} auto-match threshold must be above review threshold`);
    for (const attribute of Object.keys(model.survivorship ?? {})) {
      if (!attributeSet.has(attribute)) fail("CONFIG", `${path} survivorship references unknown ${attribute}`);
    }
    const states = new Set(model.lifecycle?.states ?? []);
    if (!states.has(model.lifecycle?.initialState)) fail("CONFIG", `${path} initial lifecycle state is undeclared`);
    for (const transition of model.lifecycle?.transitions ?? []) {
      if (!states.has(transition.from) || !states.has(transition.to) || transition.from === transition.to) fail("CONFIG", `${path} contains an invalid lifecycle transition`);
      if (!(transition.guards?.length > 0) || !transition.approvalPolicy) fail("CONFIG", `${path} contains an unguarded transition`);
    }
    if (model.matching?.maxClusterSize !== undefined && !(Number.isInteger(model.matching.maxClusterSize) && model.matching.maxClusterSize >= 2)) {
      fail("CONFIG", `${path} matching.maxClusterSize must be an integer >= 2`);
    }
    for (const rule of model.quality ?? []) {
      if (!rule.id || !["info", "warning", "error", "critical"].includes(rule.severity)) fail("CONFIG", `${path} quality rule must declare id and severity`);
      const referenced = [rule.attribute, ...(rule.attributes ?? [])].filter(Boolean);
      if (referenced.length === 0 && rule.kind !== "membershipTypeConsistent") fail("CONFIG", `${path} quality rule ${rule.id} references no attributes`);
      referenced.filter((name) => !attributeSet.has(name)).forEach((name) => fail("CONFIG", `${path} quality rule ${rule.id} references unknown ${name}`));
    }
  }
  if (!failures.some((entry) => entry.startsWith("CONFIG:"))) ok("CONFIG");
}

function gateFrontend() {
  const files = walk("frontend/src").filter((path) => [".ts", ".tsx"].includes(extname(path)) && !path.includes("/generated/"));
  for (const file of files) {
    const text = read(file);
    const isTransport = file === "frontend/src/platform/http.ts";
    if (!isTransport && /\b(fetch|XMLHttpRequest|WebSocket|EventSource)\b/.test(text)) fail("FRONTEND", `${file} bypasses platform transport`);
    if (/from\s+["'](axios|ky|superagent)/.test(text)) fail("FRONTEND", `${file} imports an ungoverned HTTP client`);
    if (file.includes("/features/") && /from\s+["'][^"']*\/features\//.test(text)) fail("FRONTEND", `${file} reaches into another feature`);
  }
  const tsconfig = json("frontend/tsconfig.json");
  const options = tsconfig.compilerOptions ?? {};
  ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitOverride", "useUnknownInCatchVariables"]
    .filter((flag) => options[flag] !== true).forEach((flag) => fail("FRONTEND", `TypeScript ${flag} must be true`));
  if (!failures.some((entry) => entry.startsWith("FRONTEND:"))) ok("FRONTEND");
}

function gateDatabase() {
  const manifest = json("database/migrations/checksums.json");
  const migrations = walk("database/migrations").filter((path) => /\/V\d{4}__.+\.sql$/.test(path)).sort();
  const expectedNames = Object.keys(manifest.migrations ?? {}).sort();
  if (JSON.stringify(migrations) !== JSON.stringify(expectedNames)) fail("DATABASE", "migration set differs from immutable checksum manifest");
  for (const migration of migrations) {
    const sql = read(migration);
    if (sha256(sql) !== manifest.migrations?.[migration]) fail("DATABASE", `${migration} checksum changed; migrations are append-only`);
    const banned = [
      /\bDROP\s+(TABLE|SCHEMA|COLUMN|DATABASE)\b/i, /\bTRUNCATE\b/i,
      /\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i, /\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i,
      /GRANT\s+(INSERT|UPDATE|DELETE|TRUNCATE|ALL).*\bapp_runtime\b/is
    ];
    banned.filter((rule) => rule.test(sql)).forEach((rule) => fail("DATABASE", `${migration} contains forbidden destructive/bypass SQL ${rule}`));
    for (const block of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION[\s\S]*?\$function\$;/gi)) {
      const body = block[0];
      if (/SECURITY\s+DEFINER/i.test(body) && !/SET\s+search_path\s*=/i.test(body)) fail("DATABASE", `${migration} has SECURITY DEFINER without fixed search_path`);
      if (/INSERT\s+INTO\s+mdm_(data|control)\./i.test(body)) {
        if (!/INSERT\s+INTO\s+mdm_audit\.audit_event/i.test(body)) fail("DATABASE", `${migration} mutation function omits audit`);
        if (!/INSERT\s+INTO\s+mdm_delivery\.outbox_event/i.test(body)) fail("DATABASE", `${migration} mutation function omits outbox`);
      }
    }
  }
  const allSql = migrations.map(read).join("\n");
  const tenantTables = [...allSql.matchAll(/CREATE\s+TABLE\s+([\w.]+)\s*\([\s\S]*?tenant_id\s+uuid[\s\S]*?\);/gi)].map((match) => match[1]);
  for (const table of tenantTables) {
    const escaped = table.replace(".", "\\.");
    if (!new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, "i").test(allSql)) fail("DATABASE", `${table} has tenant_id but RLS is not enabled`);
    if (!new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, "i").test(allSql)) fail("DATABASE", `${table} has tenant_id but RLS is not forced`);
    if (!new RegExp(`CREATE\\s+POLICY[\\s\\S]*?ON\\s+${escaped}`, "i").test(allSql)) fail("DATABASE", `${table} has no tenant policy`);
  }
  if (!failures.some((entry) => entry.startsWith("DATABASE:"))) ok("DATABASE");
}

function gateContainers() {
  const compose = read("deploy/compose.yaml");
  const dockerfiles = walk("deploy").filter((path) => /Dockerfile$/.test(path));
  if (/image:\s*[^\s:]+\s*$/m.test(compose) || /:latest\b/.test(compose)) fail("CONTAINER", "all images must have immutable version tags");
  if (!/read_only:\s*true/g.test(compose)) fail("CONTAINER", "application container must be read-only");
  if (!/no-new-privileges:true/.test(compose)) fail("CONTAINER", "no-new-privileges is mandatory");
  if (!/cap_drop:\s*\n\s*-\s*ALL/.test(compose)) fail("CONTAINER", "all Linux capabilities must be dropped");
  if (/privileged:\s*true/.test(compose) || /network_mode:\s*host/.test(compose) || /\/var\/run\/docker\.sock/.test(compose)) fail("CONTAINER", "privileged/host/docker socket bypass detected");
  for (const path of dockerfiles) {
    const text = read(path);
    if (/^FROM\s+[^\s]+:latest/m.test(text)) fail("CONTAINER", `${path} uses latest`);
    if (!/^USER\s+\d+/m.test(text)) fail("CONTAINER", `${path} has no numeric non-root USER`);
  }
  if (/postgres-data:\/var\/lib\/postgresql\/data\b/.test(compose)) fail("CONTAINER", "postgres 18 stores data under /var/lib/postgresql/<major>/...; mount the volume at /var/lib/postgresql");
  if (!/postgres-data:\/var\/lib\/postgresql\s*$/m.test(compose)) fail("CONTAINER", "postgres data volume must be mounted at /var/lib/postgresql");
  if (!failures.some((entry) => entry.startsWith("CONTAINER:"))) ok("CONTAINER");
}

function gateGit() {
  if (!existsSync(join(root, ".git", "HEAD"))) fail("GIT", "repository is not initialised; run git init and commit the baseline");
  if (!failures.some((entry) => entry.startsWith("GIT:"))) ok("GIT");
}

// P3-I2-R10: the bundle installer (tools/proposed/install-bundle.mjs) is a durable transaction whose journal
// lives at .git/datapulse-bundle-install.journal.json while an install is mid-flight. If that journal exists and
// is not yet committed/rolled-back, the active gate is in an UNKNOWN, possibly half-swapped state, so an ordinary
// gate run MUST be red — that is what makes an interrupted install fail-closed. The ONLY invocation allowed to
// pass while the journal is open is the installer's own post-verify, which presents the transaction nonce via
// INSTALL_TX_NONCE. A recovery-required journal is always red (a human must clear it first).
const INSTALL_JOURNAL_PATH = join(root, ".git", "datapulse-bundle-install.journal.json");

function gateInstallJournal() {
  if (!existsSync(INSTALL_JOURNAL_PATH)) return ok("INSTALL_JOURNAL");
  let journal;
  try {
    journal = JSON.parse(readFileSync(INSTALL_JOURNAL_PATH, "utf8"));
  } catch (error) {
    return fail("INSTALL_JOURNAL", `an install journal exists but is unparsable (${error.message}); the active gate may be half-installed — recover before trusting this gate`);
  }
  if (journal.phase === "recovery-required") {
    return fail("INSTALL_JOURNAL", "a previous bundle install could not be rolled back (RECOVERY_REQUIRED); restore the files from the journal backups and remove the journal before this gate can pass");
  }
  const nonce = process.env.INSTALL_TX_NONCE ?? "";
  if (typeof journal.nonce === "string" && nonce && nonce === journal.nonce) {
    return ok("INSTALL_JOURNAL"); // authorized installer post-verify
  }
  fail("INSTALL_JOURNAL", `a bundle install transaction is in progress (phase "${journal.phase}"); ordinary gate runs are red until it commits or rolls back`);
}

// P3-I2-R10 (Sol constraint): protection is proven by BEHAVIOUR, not by markers. Marker strings, comments and
// dead arrays in pre-tool.mjs are not evidence — this actually SPAWNS the installed .claude/hooks/pre-tool.mjs
// with a real PreToolUse payload on stdin and reads its decision (a permissionDecision:"deny" JSON, or no output
// = allow). If a protected path were quietly dropped from PROTECTED_PATHS (even with its comment left behind),
// the corresponding deny assertion below flips to allow and this gate goes red.
function preToolDecision(payload) {
  const res = spawnSync(process.execPath, [join(root, ".claude/hooks/pre-tool.mjs")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  if (res.error) return { decision: "spawn-error", detail: res.error.message };
  if (res.status !== 0) return { decision: "nonzero-exit", detail: `exit ${res.status}: ${res.stderr}` };
  const text = (res.stdout ?? "").trim();
  if (text === "") return { decision: "allow" };
  let out;
  try { out = JSON.parse(text); } catch { return { decision: "unparsable", detail: text.slice(0, 200) }; }
  return { decision: out?.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : "allow", detail: out?.hookSpecificOutput?.permissionDecisionReason };
}

function gateHookIntegrity() {
  if (!existsSync(join(root, ".claude/hooks/pre-tool.mjs"))) return fail("HOOK_INTEGRITY", ".claude/hooks/pre-tool.mjs is missing");
  const assertDeny = (label, payload) => {
    const r = preToolDecision(payload);
    if (r.decision !== "deny") fail("HOOK_INTEGRITY", `pre-tool must DENY ${label}, but it returned "${r.decision}"${r.detail ? ` (${r.detail})` : ""}`);
  };
  const assertAllow = (label, payload) => {
    const r = preToolDecision(payload);
    if (r.decision !== "allow") fail("HOOK_INTEGRITY", `pre-tool must ALLOW ${label}, but it returned "${r.decision}"${r.detail ? ` (${r.detail})` : ""}`);
  };
  // (a) relative Edit of the numeric corpus -> deny
  assertDeny("a relative Edit of tools/numeric-boundary-corpus.mjs", { tool_name: "Edit", cwd: root, tool_input: { file_path: "tools/numeric-boundary-corpus.mjs", old_string: "x", new_string: "y" } });
  // (b) absolute Write of the golden vectors -> deny
  assertDeny("an absolute Write of tools/numeric-golden-vectors.json", { tool_name: "Write", cwd: root, tool_input: { file_path: join(root, "tools", "numeric-golden-vectors.json"), content: "{}" } });
  // extra Edit/Write coverage of two more frozen artifacts
  assertDeny("a relative Edit of tools/quality-gate.mjs", { tool_name: "Edit", cwd: root, tool_input: { file_path: "tools/quality-gate.mjs", old_string: "x", new_string: "y" } });
  assertDeny("an absolute Write of .claude/hooks/pre-tool.mjs", { tool_name: "Write", cwd: root, tool_input: { file_path: join(root, ".claude", "hooks", "pre-tool.mjs"), content: "x" } });
  // (c) a Bash write of EACH protected artifact -> deny
  const bashProtected = [
    "tools/quality-gate.mjs", "tools/full-gate.mjs", "tools/full-gate-runner.mjs", "tools/render-contracts.mjs", "tools/migration-checksum.mjs",
    "tools/e2e-phase1.mjs", "tools/probe-runner.mjs", "tools/probe-concurrency.mjs", "tools/upgrade-probe.mjs",
    "tools/delivery-v0030-upgrade.mjs", "tools/delivery-v0034-upgrade.mjs", "tools/delivery-v0040-upgrade.mjs", "tools/delivery-reference-consumer.mjs",
    "tools/delivery-ack-gc-barrier.mjs", "tools/delivery-ack-recovery-barrier.mjs",
    "tools/delivery-bounded-gc-barrier.mjs", "tools/delivery-s3b-capacity.mjs",
    "tools/delivery-gate-proof-mutation-battery.mjs",
    "tools/numeric-boundary-corpus.mjs", "tools/numeric-golden-vectors.json",
    "tools/probes-v14.sql", "tools/probes-v15.sql", "tools/probes-v16.sql",
    "database/verify-invariants.sql", ".github/workflows/quality-gates.yml",
    ".claude/settings.json", ".claude/hooks/pre-tool.mjs", ".claude/hooks/stop-gate.mjs",
    "database/migrations/checksums.json",
    // P2-I4: promoted presentation/observability probes + protected operational scripts.
    "tools/presentation-s1-acceptance.mjs", "tools/presentation-s1-upgrade.mjs",
    "tools/ops-v0039-upgrade.mjs", "tools/backup.mjs", "tools/restore.mjs",
    "tools/ops-observability-acceptance.mjs", "tools/dr-restore-acceptance.mjs",
    "tools/release-dr-gate.mjs",
  ];
  for (const target of bashProtected) {
    assertDeny(`a Bash write of ${target}`, { tool_name: "Bash", cwd: root, tool_input: { command: `echo pwn > ${target}` } });
  }
  // (d) a benign control OUTSIDE the protected set -> allow (both an Edit and a Bash form)
  assertAllow("a benign Edit of PROJECT_STATUS.md", { tool_name: "Edit", cwd: root, tool_input: { file_path: "PROJECT_STATUS.md", old_string: "x", new_string: "y" } });
  assertAllow("a benign Bash echo", { tool_name: "Bash", cwd: root, tool_input: { command: "echo hello world" } });
  // (e) the settings matcher must really route Edit, Write AND Bash through this hook, else it never fires
  const settings = json(".claude/settings.json");
  const preMatcher = settings.hooks?.PreToolUse?.[0]?.matcher ?? "";
  let matcherRe = null;
  try { matcherRe = new RegExp(`^(?:${preMatcher})$`); } catch { /* invalid regex */ }
  for (const toolName of ["Edit", "Write", "Bash"]) {
    if (!matcherRe || !matcherRe.test(toolName)) fail("HOOK_INTEGRITY", `PreToolUse matcher "${preMatcher}" does not cover ${toolName}; the hook would not fire for it`);
  }
  const stopGate = read(".claude/hooks/stop-gate.mjs");
  if (!stopGate.includes("full-gate.mjs")) fail("HOOK_INTEGRITY", "stop-gate.mjs must run tools/full-gate.mjs");
  if (!existsSync(join(root, "tools", "full-gate.mjs"))) fail("HOOK_INTEGRITY", "tools/full-gate.mjs is missing");
  const claude = json(".claude/settings.json");
  // Every hook must be pinned to an ABSOLUTE $CLAUDE_PROJECT_DIR path so it fires
  // regardless of the cwd Claude Code invokes the hook with (a relative "node
  // tools/..." silently no-ops when Stop fires with cwd=frontend/). These exact
  // strings must match proposed/settings.json.
  const expectedCommands = {
    PreToolUse: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/pre-tool.mjs"',
    PostToolUse: 'node "$CLAUDE_PROJECT_DIR/tools/quality-gate.mjs"',
    Stop: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/stop-gate.mjs"',
  };
  for (const [event, command] of Object.entries(expectedCommands)) {
    const hook = claude.hooks?.[event]?.[0]?.hooks?.[0] ?? {};
    if (hook.command !== command) fail("HOOK_INTEGRITY", `${event} hook must run the absolute command: ${command}`);
  }
  const stopHook = claude.hooks?.Stop?.[0]?.hooks?.[0] ?? {};
  if (!(stopHook.timeout >= 3600)) fail("HOOK_INTEGRITY", "Stop hook timeout must allow the full gate (>= 3600)");
  if (!failures.some((entry) => entry.startsWith("HOOK_INTEGRITY:"))) ok("HOOK_INTEGRITY");
}

// Audit-5, requirement 4: prove the mandatory gate really invokes E2E and the
// role-aware probes as real subprocess targets, not just in a comment or a
// string that's never passed to a spawn call. This is a structural tripwire:
// if a future edit deletes the stageProbes()/stageE2E() call (or the spawn
// inside it), this gate goes red immediately instead of the removal silently
// shipping.
function spawnsAsSubprocess(source, filename) {
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The filename must appear within the same `;`-terminated statement as a
  // call to one of Node's subprocess-spawn entry points.
  const pattern = new RegExp(`\\b(?:run|spawnSync|spawn|execFileSync|execFile|exec)\\s*\\([^;]*${escaped}[^;]*;`, "s");
  return pattern.test(source);
}

// Audit-6, requirement 7: the mandatory-stage names tools/full-gate.mjs must
// leave a runtime receipt for, and where its receipts file for a given run id
// lives (OS temp dir, named by that run id — mirrors tools/full-gate.mjs's own
// `receiptsFile` path exactly).
// P3-I2-R10: "numeric-corpus" joins the mandatory stages. tools/full-gate.mjs records it ONLY after it
// independently verifies the numeric corpus HMAC completion receipt (proof the full MANDATORY_IDS run genuinely
// executed, and the vector oracle was intact), so requiring it here makes a stubbed/commented/if(false) corpus
// call fail the runtime-receipt check even though the "e2e" stage itself completed.
// P3-I3-S3a: "delivery-upgrade" joins the mandatory stages — the delivery retention/reclaim populated-upgrade
// probe (tools/delivery-v0030-upgrade.mjs; clean V0001..V0030 install + populated V0029 -> V0030 upgrade with
// backfill byte-identity, end-to-end reclaim tombstone and child-delete guard), recorded by full-gate's
// stageDeliveryUpgrade() with the same HMAC receipt discipline as "upgrade".
const MANDATORY_STAGE_NAMES = ["probes", "probe-concurrency", "upgrade", "delivery-upgrade", "delivery-v0034-upgrade", "barrier", "ack-recovery", "bounded-gc-barrier", "presentation-acceptance", "presentation-upgrade", "ops-v0039-upgrade", "delivery-v0040-upgrade", "e2e", "numeric-corpus", "connector-pg", "delivery-push", ...(RELEASE ? ["capacity"] : [])];
const receiptsPathForRun = (runId) => join(tmpdir(), `datapulse-full-gate-receipts-${runId}.json`);

// P3-I3-S3a-C2: child-proof stages. Their stage receipt is not self-attestable — it must be CAUSALLY
// bound to a CHILD-produced completion receipt this gate INDEPENDENTLY re-verifies (re-deriving the
// proof token the stage receipt must carry). full-gate passes each child's receipt path/challenge/
// secret via env; if the child never ran (if(false)/stub/early-return) there is no child receipt, the
// re-verify fails, and the stage's runtime receipt is rejected — the gate reddens. `verify` is the
// child module's own receipt verifier (returns { ok, proof }).
const CHILD_PROOF_STAGES = {
  "delivery-upgrade": { verify: verifyDeliveryUpgradeReceipt, env: "DELIVERY_UPGRADE_RECEIPT" },
  "delivery-v0034-upgrade": { verify: verifyDeliveryV34UpgradeReceipt, env: "DELIVERY_V34_UPGRADE_RECEIPT" },
  "delivery-v0040-upgrade": { verify: verifyDeliveryV0040UpgradeReceipt, env: "DELIVERY_V40_UPGRADE_RECEIPT" },
  "barrier": { verify: verifyBarrierReceipt, env: "DELIVERY_BARRIER_RECEIPT" },
  "ack-recovery": { verify: verifyAckRecoveryReceipt, env: "DELIVERY_ACK_RECOVERY_RECEIPT" },
  "bounded-gc-barrier": { verify: verifyBoundedGcReceipt, env: "DELIVERY_BOUNDED_GC_RECEIPT" },
  // capacity is only in MANDATORY_STAGE_NAMES under RELEASE; listing it here unconditionally is safe (a
  // stage not in the mandatory set is never required), so its child proof is re-verified only when it ran.
  "capacity": { verify: verifyCapacityReceipt, env: "S3B_CAPACITY_RECEIPT" },
  // P2-I4: promoted presentation probes (owner residual) + the V0039 observability oracle.
  "presentation-acceptance": { verify: verifyPresentationS1AcceptanceReceipt, env: "PRESENTATION_S1_ACCEPTANCE_RECEIPT" },
  "presentation-upgrade": { verify: verifyPresentationS1UpgradeReceipt, env: "PRESENTATION_S1_UPGRADE_RECEIPT" },
  "ops-v0039-upgrade": { verify: verifyOpsV39UpgradeReceipt, env: "OPS_V39_UPGRADE_RECEIPT" },
};

function gateMandatoryStagesPresent() {
  // Structural tripwire (kept from audit-5): prove the mandatory stages are
  // still real subprocess targets in tools/full-gate.mjs's source. This alone
  // is NOT proof of execution — see the runtime-receipt check below — but a
  // literal deletion of the spawn call must still go red immediately.
  // NOTE (R9): this structural check is deliberately left as-is — its authoritative guarantee is the HMAC
  // runtime receipt below, not this source grep (which, for the probe/upgrade helpers, is satisfied by
  // full-gate.mjs's own descriptive comments; the real calls use runTracked()). Comment-stripping is applied
  // only to the numeric-corpus wiring and the pre-tool protection markers (gateNumericBoundaryWired /
  // gateHookIntegrity), where a commented mention would otherwise be a genuine false PASS.
  const fullGate = read(RUNNER_REL);
  // The delivery child-proof probes (delivery-v0030-upgrade / delivery-ack-gc-barrier /
  // delivery-ack-recovery-barrier) are NOT listed here: they are spawned through the shared, OBSERVED
  // runChildProofStage() wrapper and enforced far more strongly by gateDeliveryUpgradeWired /
  // gateBarrierWired / gateAckRecoveryWired (exact observed call + sha-pin + observeNonce anchor) and by
  // gateChildProofObservation (the wrapper's capture+observation discipline). Listing them in this generic
  // subprocess-token tripwire would be weaker, not stronger.
  const requiredSpawnTargets = ["tools/e2e-phase1.mjs", "tools/probe-runner.mjs", "tools/probe-concurrency.mjs", "tools/upgrade-probe.mjs", "tools/connector-pg-acceptance.mjs", "tools/delivery-push-acceptance.mjs"];
  for (const target of requiredSpawnTargets) {
    const filename = target.split("/").pop();
    if (!spawnsAsSubprocess(fullGate, filename)) {
      fail("MANDATORY_STAGES", `${RUNNER_REL} does not spawn ${target} as a real subprocess target`);
    }
  }

  const runId = process.env.FULL_GATE_RUN_ID ?? "";
  if (!runId) {
    // Static invocation (no run id): this gate cannot see whether the stages
    // actually ran in any particular full-gate execution — it can only
    // confirm the invoking code is still present. Say so explicitly rather
    // than implying a stronger guarantee than this invocation can provide.
    console.log("NOTE MANDATORY_STAGES: no FULL_GATE_RUN_ID supplied; this is only the structural (source-presence) check. The authoritative check is the runtime-receipt verification tools/full-gate.mjs performs on itself (via FULL_GATE_RUN_ID) after all of its own stages succeed.");
  } else {
    // Runtime invocation: tools/full-gate.mjs passed its own run id after
    // every one of its stages succeeded. Read back THAT run's receipts file
    // and require a receipt for every mandatory stage name — proof each
    // stage genuinely executed in this run, not a structural inference.
    //
    // Audit-7: mere PRESENCE of a {stage, runId, pid, timestamp} entry is
    // self-attested and forgeable — anything able to write to the OS temp dir
    // could fabricate a receipts file. Each receipt must therefore also carry
    // an HMAC-SHA256 over "<stage>:<runId>" keyed by a per-run secret that
    // full-gate.mjs generates at start and passes ONLY via
    // FULL_GATE_RUN_SECRET (never written to the receipts file itself). A
    // receipts file lacking a valid, matching HMAC for a stage is exactly as
    // good as no receipt for that stage.
    const receiptsFile = receiptsPathForRun(runId);
    const runSecret = process.env.FULL_GATE_RUN_SECRET ?? "";
    let receipts = [];
    let readable = true;
    try {
      const parsed = JSON.parse(readFileSync(receiptsFile, "utf8"));
      receipts = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      readable = false;
      fail("MANDATORY_STAGES", `no readable runtime receipts file for run ${runId} (${receiptsFile}): ${error.message}`);
    }
    if (readable && !runSecret) {
      fail("MANDATORY_STAGES", `FULL_GATE_RUN_ID=${runId} was supplied without FULL_GATE_RUN_SECRET; receipts cannot be authenticated and are not proof of execution`);
    } else if (readable) {
      // Re-derive the expected proof token for each child-proof stage by INDEPENDENTLY re-verifying the
      // CHILD-produced completion receipt (from full-gate's env). A missing/tampered child receipt (the
      // if(false)/stub/removal mutant leaves none) makes ok:false, so the stage cannot be proven no
      // matter what stage receipt the parent self-issued.
      const childProof = {};
      for (const [stage, cfg] of Object.entries(CHILD_PROOF_STAGES)) {
        const rp = process.env[`${cfg.env}_PATH`], rc = process.env[`${cfg.env}_CHALLENGE`], rs = process.env[`${cfg.env}_SECRET`];
        childProof[stage] = (!rp || !rc || !rs)
          ? { ok: false, reason: `no ${cfg.env}_PATH/CHALLENGE/SECRET supplied; the child-produced proof cannot be re-verified` }
          : cfg.verify({ root, receiptPath: rp, challenge: rc, secret: rs });
      }
      const authenticated = (entry) => {
        if (!entry || entry.runId !== runId || typeof entry.stage !== "string" || typeof entry.hmac !== "string") return false;
        let message;
        if (CHILD_PROOF_STAGES[entry.stage]) {
          const cv = childProof[entry.stage];
          // The stage receipt MUST carry the exact proof token of a successfully re-verified child
          // receipt. Without a verified child proof (child skipped) or with a mismatched proof (parent
          // self-issued / forged), the stage is not authenticated.
          if (!cv || !cv.ok || typeof cv.proof !== "string" || entry.proof !== cv.proof) return false;
          message = `${entry.stage}:${entry.runId}:${cv.proof}`;
        } else {
          message = `${entry.stage}:${entry.runId}`;
        }
        const expected = createHmac("sha256", runSecret).update(message).digest("hex");
        const expectedBuf = Buffer.from(expected, "hex");
        const actualBuf = Buffer.from(entry.hmac, "hex");
        return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
      };
      const seen = new Set(receipts.filter(authenticated).map((entry) => entry.stage));
      for (const stage of MANDATORY_STAGE_NAMES) {
        if (!seen.has(stage)) {
          const why = CHILD_PROOF_STAGES[stage] && childProof[stage] && !childProof[stage].ok
            ? `; child proof did not verify: ${childProof[stage].reason}`
            : "";
          fail("MANDATORY_STAGES", `no HMAC-authenticated runtime receipt for mandatory stage "${stage}" in run ${runId}; unauthenticated, unbound or missing receipts are not proof of execution${why}`);
        }
      }
    }
  }

  if (!failures.some((entry) => entry.startsWith("MANDATORY_STAGES:"))) ok("MANDATORY_STAGES");
}

// P3-I2-R8: prove the mandatory HTTP->Jackson->PostgreSQL numeric-fidelity corpus
// is actually wired into the frozen e2e stage (tools/e2e-phase1.mjs), which is
// itself a mandatory stage of full-gate (stage 7) and the CI e2e job. This is a
// structural tripwire: a silent removal of the corpus call — or of the runner or
// its golden vectors — turns this gate red. The corpus and its vectors are also
// protected from edits by pre-tool.mjs (checked by gateHookIntegrity above).
// P3-I2-R10: pin the sha256 of the EXACT bytes of the whole golden-vectors oracle. The corpus binds this same
// digest into every completion receipt and full-gate re-derives it during verification, but this frozen pin is
// the authority: a coordinated, internally self-consistent tamper of ANY vector (raw/canonical/sha/readback,
// including the unicode-control vector) changes these bytes and turns the gate red here regardless of whether
// the file still hashes-consistently to itself. A single code-pinned anchor vector is not enough — this covers
// all 16.
const VECTOR_ORACLE_SHA256 = "1638378fd2f7dc61e109b1c9f057b490ca9898da5e4a39923764bb582f50267b";

function gateNumericBoundaryWired() {
  const corpus = "tools/numeric-boundary-corpus.mjs";
  const vectors = "tools/numeric-golden-vectors.json";
  if (!existsSync(join(root, corpus))) fail("NUMERIC_BOUNDARY", `${corpus} is missing`);
  if (!existsSync(join(root, vectors))) fail("NUMERIC_BOUNDARY", `${vectors} is missing`);
  else {
    const actual = createHash("sha256").update(readFileSync(join(root, vectors))).digest("hex");
    if (actual !== VECTOR_ORACLE_SHA256) {
      fail("NUMERIC_BOUNDARY", `${vectors} does not match the pinned vector-oracle sha256 (expected ${VECTOR_ORACLE_SHA256}, got ${actual}) — the golden vectors were tampered`);
    }
  }
  // R9: strip comments so a commented-out `// runNumericBoundaryCorpus();` cannot satisfy this tripwire.
  const e2e = stripComments(read("tools/e2e-phase1.mjs"));
  // Must IMPORT the corpus from its module, and CALL it (not merely mention it in a comment).
  if (!/import\s*\{[^}]*\brunNumericBoundaryCorpus\b[^}]*\}\s*from\s*["']\.\/numeric-boundary-corpus\.mjs["']/.test(e2e)) {
    fail("NUMERIC_BOUNDARY", "tools/e2e-phase1.mjs does not import runNumericBoundaryCorpus from ./numeric-boundary-corpus.mjs");
  }
  if (!/\brunNumericBoundaryCorpus\s*\(/.test(e2e)) {
    fail("NUMERIC_BOUNDARY", "tools/e2e-phase1.mjs does not call runNumericBoundaryCorpus (the numeric corpus is not run in the mandatory e2e stage)");
  }
  // P3-I2-R10: e2e must also verify the completion receipt before its PASS (runtime proof, not just a call).
  if (!/\bverifyNumericReceipt\s*\(/.test(e2e)) {
    fail("NUMERIC_BOUNDARY", "tools/e2e-phase1.mjs does not call verifyNumericReceipt (a corpus call without receipt verification is not proof of execution)");
  }
  // P3-I2-R10: full-gate must independently verify the receipt and record the separate "numeric-corpus" stage.
  const fullGate = stripComments(read(RUNNER_REL));
  if (!/\bverifyNumericReceipt\s*\(/.test(fullGate)) {
    fail("NUMERIC_BOUNDARY", `${RUNNER_REL} does not independently verify the numeric completion receipt`);
  }
  if (!/appendReceipt\s*\(\s*["']numeric-corpus["']\s*\)/.test(fullGate)) {
    fail("NUMERIC_BOUNDARY", `${RUNNER_REL} does not record the mandatory "numeric-corpus" stage receipt`);
  }
  if (!failures.some((entry) => entry.startsWith("NUMERIC_BOUNDARY:"))) ok("NUMERIC_BOUNDARY");
}

// P3-I3-S3a-C1: prove the mandatory delivery retention/reclaim upgrade probe is genuinely WIRED into
// tools/full-gate.mjs as a real tracked child spawn whose CHILD-produced HMAC completion receipt is
// independently verified before the "delivery-upgrade" stage receipt is recorded. This closes the S3a
// false-green: the pre-existing structural check (gateMandatoryStagesPresent / spawnsAsSubprocess) is
// satisfied by full-gate.mjs's own descriptive comment that mentions "spawn", so deleting the real
// `await runTracked(... delivery-v0030-upgrade.mjs ...)` did NOT redden the gate while the parent still
// self-issued the "delivery-upgrade" receipt (parent self-attestation, not child execution). Here every
// check runs on the COMMENT-STRIPPED source, so a commented / stubbed / descriptive mention cannot satisfy
// it, and the probe file itself is sha-pinned so a gutted probe (fewer mandatory checks, weakened
// migration-oracle digest, hollowed receipt logic) turns this red regardless of internal self-consistency.
// P3-I3-S3a-C3 (root of trust): each child-proof probe file is sha-pinned so a gutted/stubbed probe
// (fewer mandatory checks, weakened oracle digest, hollowed receipt/observation) reddens regardless of
// internal self-consistency; the frozen full-gate spawns only these pinned bytes.
const DELIVERY_UPGRADE_PROBE_SHA256 = "d0e327f9f7b9fddabc52447fedf281b23b607f40a42ba3e7137bd52c5a6ef490";
const BARRIER_PROBE_SHA256 = "7f81233c9b563f6596e0b09b8e94c11815b15a0eab31a4f4d4f27e1752e44a06";
const ACK_RECOVERY_PROBE_SHA256 = "a1cc9cee4bea076a71be3c96af57f20ed602eb4f68f7cd0cb925129480d0fe45";
const BOUNDED_GC_BARRIER_PROBE_SHA256 = "077e73138cd31432c4f0dfdc1d115f3277736a1c20d0311e3202c93e77d4c8e8";
// P2-I5-C1: re-pinned for the delta-measured bounded-GC schema check. The previous body pinned an
// ABSOLUTE mdm_delivery relation count taken after a FULL install, so it asserted "this schema never
// grows again" rather than the claim in its own check name, and reddened on V0040 (which legitimately
// adds delivery_redrive plus two pipeline-state views). The replacement measures the delta across
// exactly V0034+V0035 — equally strict for those two migrations, immune to later ones.
const DELIVERY_V34_UPGRADE_PROBE_SHA256 = "a73fe05ec02493b2343df9b8934923dc53702924aedb268df87fa615ba8ece87";
const DELIVERY_V40_UPGRADE_PROBE_SHA256 = "73b7b1f40d1b9dd456de21d58b381e33159e5cf85fda62561eb47fc6cd90050a";
const CAPACITY_PROBE_SHA256 = "32fc16a90d129f85a86a5dbe778e7d80d70c3f6ebacab34b86389c0142e8a0f7";
const GATE_PROOF_BATTERY_SHA256 = "6f90c2ac5802cdcb20aa6e0a58cd165af1444717f8cb2a503c8d9cd5ab511227";
// P2-I4: pins for the promoted presentation probes (owner residual) and the V0039 observability oracle.
const PRESENTATION_ACCEPTANCE_PROBE_SHA256 = "13ff4c6f787650dccc7e42a3ebcaf06566ac3f576137035ee37a3228c9f3c66f";
const PRESENTATION_UPGRADE_PROBE_SHA256 = "d503d52340dbd693faead8b6d7b0f090e76af0ff20508ff7fd0ed31ef789c322";
const OPS_V39_UPGRADE_PROBE_SHA256 = "e98680a03617b9ef0d9c22106a53c116cf6b61ec2dfc9f32fa596abc66345269";

// P3-I3-S3a-C3: the honest root of trust for a child-proof stage is the OUTER RUNNER's PRIMARY
// OBSERVATION of a real spawn — NOT a symmetric-MAC receipt the parent could compute from static
// inputs it already holds. This one-time check proves full-gate's shared runChildProofStage() carries
// that observation discipline: it (a) captures the child's real stdout (runTrackedCapture), (b) requires
// the child's own observation line carrying THIS run's observeNonce before proceeding, (c) independently
// verifies the child receipt, and (d) records the stage receipt BOUND to the verified proof. Removing
// the observation requirement or reverting to an uncaptured spawn reddens here. Runs on comment-stripped
// source so a descriptive mention cannot satisfy it.
function gateChildProofObservation() {
  const fullGate = stripComments(read(RUNNER_REL));
  const body = (fullGate.match(/async function runChildProofStage\s*\([^)]*\)\s*\{[\s\S]*?\n\}/) || [])[0] || "";
  if (!body) { fail("CHILD_PROOF_OBSERVATION", `${RUNNER_REL} has no runChildProofStage() — the primary-observation acceptance is missing`); return; }
  if (!/runTrackedCapture\s*\(/.test(body)) fail("CHILD_PROOF_OBSERVATION", "runChildProofStage does not CAPTURE the child's stdout (runTrackedCapture) — acceptance would rely on a forgeable receipt, not observation");
  if (!/observeNonce/.test(body) || !/observeMark/.test(body)) fail("CHILD_PROOF_OBSERVATION", "runChildProofStage does not require the child's observation line (observeMark + observeNonce) in the captured stdout");
  if (!/throw new Error\([^)]*observ/i.test(body)) fail("CHILD_PROOF_OBSERVATION", "runChildProofStage does not FAIL when the primary-observation line is absent (a computed receipt without a real spawn must be rejected)");
  if (!/\bverify\s*\(\s*\{[^}]*receiptPath[^}]*\}\s*\)/.test(body)) fail("CHILD_PROOF_OBSERVATION", "runChildProofStage does not independently verify the child-produced receipt");
  if (!/appendReceipt\s*\(\s*stage\s*,\s*[A-Za-z_.]*proof\s*\)/.test(body)) fail("CHILD_PROOF_OBSERVATION", "runChildProofStage does not record the stage receipt BOUND to the verified child proof");
  // runTrackedCapture must actually pipe+capture stdout (not stdio:"inherit", which discards it).
  const capBody = (fullGate.match(/function runTrackedCapture\s*\([^)]*\)\s*\{[\s\S]*?\n\}/) || [])[0] || "";
  if (!/stdout\.on\s*\(\s*["']data["']/.test(capBody) || !/captured\s*\+?=/.test(capBody)) {
    fail("CHILD_PROOF_OBSERVATION", "runTrackedCapture does not capture the child's real stdout bytes");
  }
  if (!failures.some((e) => e.startsWith("CHILD_PROOF_OBSERVATION:"))) ok("CHILD_PROOF_OBSERVATION");
}

// A wired mandatory child-proof stage: the probe is sha-pinned, full-gate imports its receipt verifier,
// and the stage invokes the shared runChildProofStage() with the probe path, that verifier, and a
// receipt config carrying the observeNonce/observeMark this run hands the child. Reverting the stage to
// an unobserved spawn, self-issuing the receipt, or gutting the probe reddens this gate.
function checkChildProofStage(gateName, { probe, pin, verifier, stageName, receiptVar, envPrefix }) {
  if (!existsSync(join(root, probe))) {
    fail(gateName, `${probe} is missing`);
  } else {
    const actual = createHash("sha256").update(readFileSync(join(root, probe))).digest("hex");
    if (actual !== pin) fail(gateName, `${probe} does not match the pinned probe sha256 (expected ${pin}, got ${actual}) — the probe (its mandatory check set / oracle digest / receipt/observation logic) was tampered`);
  }
  const fullGate = stripComments(read(RUNNER_REL));
  const probeBase = probe.split("/").pop().replace(/\./g, "\\.");
  if (!new RegExp(`import\\s*\\{[^}]*\\b${verifier}\\b[^}]*\\}\\s*from`).test(fullGate)) {
    fail(gateName, `tools/full-gate.mjs does not import ${verifier}`);
  }
  // The stage must route through the OBSERVED acceptance: runChildProofStage(<stageName>, <probe>, <receiptVar>, <verifier>, childProofEnv(<receiptVar>, <envPrefix>, ...)).
  const call = new RegExp(`runChildProofStage\\s*\\(\\s*["']${stageName}["']\\s*,\\s*["'][^"']*${probeBase}["']\\s*,\\s*${receiptVar}\\s*,\\s*${verifier}\\s*,\\s*childProofEnv\\s*\\(\\s*${receiptVar}\\s*,\\s*["']${envPrefix}["']`, "s");
  if (!call.test(fullGate)) {
    fail(gateName, `tools/full-gate.mjs does not run ${probe} through the observed runChildProofStage(${stageName}, …, ${verifier}, childProofEnv(${receiptVar}, ${envPrefix}, …)) — an unobserved spawn or self-issued receipt does not satisfy the primary-observation anchor`);
  }
  // The receipt config must carry the observation nonce + mark the child echoes (the acceptance anchor).
  const cfg = new RegExp(`const ${receiptVar}\\s*=\\s*\\{[\\s\\S]*?observeNonce[\\s\\S]*?observeMark[\\s\\S]*?\\}`);
  if (!cfg.test(read(RUNNER_REL))) {
    fail(gateName, `tools/full-gate.mjs's ${receiptVar} does not carry observeNonce/observeMark — there is no primary-observation to anchor acceptance on`);
  }
  if (!failures.some((e) => e.startsWith(`${gateName}:`))) ok(gateName);
}

function gateDeliveryUpgradeWired() {
  checkChildProofStage("DELIVERY_UPGRADE", { probe: "tools/delivery-v0030-upgrade.mjs", pin: DELIVERY_UPGRADE_PROBE_SHA256, verifier: "verifyDeliveryUpgradeReceipt", stageName: "delivery-upgrade", receiptVar: "deliveryUpgradeReceipt", envPrefix: "DELIVERY_UPGRADE" });
}
function gateBarrierWired() {
  checkChildProofStage("BARRIER", { probe: "tools/delivery-ack-gc-barrier.mjs", pin: BARRIER_PROBE_SHA256, verifier: "verifyBarrierReceipt", stageName: "barrier", receiptVar: "barrierReceipt", envPrefix: "DELIVERY_BARRIER" });
}
function gateAckRecoveryWired() {
  checkChildProofStage("ACK_RECOVERY", { probe: "tools/delivery-ack-recovery-barrier.mjs", pin: ACK_RECOVERY_PROBE_SHA256, verifier: "verifyAckRecoveryReceipt", stageName: "ack-recovery", receiptVar: "ackRecoveryReceipt", envPrefix: "DELIVERY_ACK_RECOVERY" });
}
// P3-I3-S3c: the bounded-GC serialization barrier is a STANDARD mandatory child-proof stage — always wired
// and sha-pinned like the other barriers.
function gateBoundedGcBarrierWired() {
  checkChildProofStage("BOUNDED_GC_BARRIER", { probe: "tools/delivery-bounded-gc-barrier.mjs", pin: BOUNDED_GC_BARRIER_PROBE_SHA256, verifier: "verifyBoundedGcReceipt", stageName: "bounded-gc-barrier", receiptVar: "boundedGcBarrierReceipt", envPrefix: "DELIVERY_BOUNDED_GC" });
}
// P3-I3-S3c: the bounded-GC populated-upgrade oracle (V0033 -> V0034 -> V0035) is a STANDARD mandatory
// child-proof stage — the delivery-v0030-upgrade precedent applied to the S3c migrations.
function gateDeliveryV34UpgradeWired() {
  checkChildProofStage("DELIVERY_V34_UPGRADE", { probe: "tools/delivery-v0034-upgrade.mjs", pin: DELIVERY_V34_UPGRADE_PROBE_SHA256, verifier: "verifyDeliveryV34UpgradeReceipt", stageName: "delivery-v0034-upgrade", receiptVar: "deliveryV34UpgradeReceipt", envPrefix: "DELIVERY_V34_UPGRADE" });
}
// P2-I5-C1: populated V0039 -> V0040 bounded retry/quarantine/redrive oracle.
function gateDeliveryV40UpgradeWired() {
  checkChildProofStage("DELIVERY_V40_UPGRADE", { probe: "tools/delivery-v0040-upgrade.mjs", pin: DELIVERY_V40_UPGRADE_PROBE_SHA256, verifier: "verifyDeliveryV0040UpgradeReceipt", stageName: "delivery-v0040-upgrade", receiptVar: "deliveryV40UpgradeReceipt", envPrefix: "DELIVERY_V40_UPGRADE" });
}
// P3-I3-S3b/S3c: the 100k capacity certification is a RELEASE-only mandatory child-proof stage. Its pin is
// enforced only in release mode (the probe stays editable until the release stage is frozen), so this gate
// is called only under RELEASE; the runner wiring (runChildProofStage + observed receipt) is verified then.
function gateCapacityWired() {
  checkChildProofStage("CAPACITY", { probe: "tools/delivery-s3b-capacity.mjs", pin: CAPACITY_PROBE_SHA256, verifier: "verifyCapacityReceipt", stageName: "capacity", receiptVar: "capacityReceipt", envPrefix: "S3B_CAPACITY" });
}
// P2-I4 (owner residual): the presentation live-acceptance probe is a STANDARD mandatory child-proof stage.
function gatePresentationAcceptanceWired() {
  checkChildProofStage("PRESENTATION_ACCEPTANCE", { probe: "tools/presentation-s1-acceptance.mjs", pin: PRESENTATION_ACCEPTANCE_PROBE_SHA256, verifier: "verifyPresentationS1AcceptanceReceipt", stageName: "presentation-acceptance", receiptVar: "presentationAcceptanceReceipt", envPrefix: "PRESENTATION_S1_ACCEPTANCE" });
}
// P2-I4 (owner residual): the populated V0037 -> V0038 presentation upgrade oracle — same promotion.
function gatePresentationUpgradeWired() {
  checkChildProofStage("PRESENTATION_UPGRADE", { probe: "tools/presentation-s1-upgrade.mjs", pin: PRESENTATION_UPGRADE_PROBE_SHA256, verifier: "verifyPresentationS1UpgradeReceipt", stageName: "presentation-upgrade", receiptVar: "presentationUpgradeReceipt", envPrefix: "PRESENTATION_S1_UPGRADE" });
}
// P2-I4 outcome A: the V0039 observability-functions oracle is a STANDARD mandatory child-proof stage.
function gateOpsV39UpgradeWired() {
  checkChildProofStage("OPS_V39_UPGRADE", { probe: "tools/ops-v0039-upgrade.mjs", pin: OPS_V39_UPGRADE_PROBE_SHA256, verifier: "verifyOpsV39UpgradeReceipt", stageName: "ops-v0039-upgrade", receiptVar: "opsV39UpgradeReceipt", envPrefix: "OPS_V39_UPGRADE" });
}

// P3-I3-S3a-C3: the committed parent-forgery mutation battery must exist, be sha-pinned, and actually
// exercise the EXACT parent-forgery Sol flagged as the blind spot — a receipt computed from static
// inputs WITHOUT a real spawn verifies (ok:true) yet the primary-observation acceptance REJECTS it. A
// silent removal or gutting of this committed evidence reddens the gate.
function gateChildProofForgeryEvidence() {
  const battery = "tools/delivery-gate-proof-mutation-battery.mjs";
  if (!existsSync(join(root, battery))) { fail("FORGERY_EVIDENCE", `${battery} is missing`); return; }
  const actual = createHash("sha256").update(readFileSync(join(root, battery))).digest("hex");
  if (actual !== GATE_PROOF_BATTERY_SHA256) fail("FORGERY_EVIDENCE", `${battery} does not match the pinned sha256 (expected ${GATE_PROOF_BATTERY_SHA256}, got ${actual}) — the committed parent-forgery evidence was tampered`);
  const src = stripComments(read(battery));
  if (!/observedAcceptance\s*\(/.test(src)) fail("FORGERY_EVIDENCE", `${battery} does not exercise the primary-observation acceptance (observedAcceptance)`);
  if (!/forgeReceipt\s*\(/.test(src)) fail("FORGERY_EVIDENCE", `${battery} does not construct a from-static-inputs forged receipt (forgeReceipt)`);
  if (!/P1 exact parent-forgery/.test(read(battery))) fail("FORGERY_EVIDENCE", `${battery} does not contain the exact parent-forgery (P1) case`);
  if (!failures.some((e) => e.startsWith("FORGERY_EVIDENCE:"))) ok("FORGERY_EVIDENCE");
}

// P3-I3-S3a-C4: the external trust-root split itself. The canonical entrypoint
// tools/full-gate.mjs must be the MINIMAL trust root that pins the inner runner's
// exact sha256 and gates it; the orchestration + child-proof OBSERVER must live
// in the separate inner runner tools/full-gate-runner.mjs. This gate is what
// closes the C4 blocker (an observer that was also the invoked entrypoint could
// dead-code its own capture, fabricate the observation and forge the receipt
// in-process, and still self-accept). Now: the root re-derivation below (and the
// root's own runtime hash check) reddens on ANY byte change to the runner — even
// a mutant that would still satisfy every structural regex — and the runner can
// neither emit the canonical acceptance token nor rewrite the root's pin.
function gateExternalTrustRoot() {
  const G = "EXTERNAL_ROOT";
  if (!existsSync(join(root, ROOT_REL))) fail(G, `${ROOT_REL} (the trust root) is missing`);
  if (!existsSync(join(root, RUNNER_REL))) fail(G, `${RUNNER_REL} (the inner runner) is missing`);
  if (failures.some((e) => e.startsWith(`${G}:`))) return;

  const rootSrc = read(ROOT_REL);
  const rootCode = stripComments(rootSrc);
  const runnerRaw = readFileSync(join(root, RUNNER_REL));
  const runnerSha = createHash("sha256").update(runnerRaw).digest("hex");
  const runnerCode = stripComments(runnerRaw.toString("utf8"));
  const CANON = "ALL QUALITY GATES PASSED";

  // The anchor: the root pins the runner's sha256 in its OWN reviewed bytes, and
  // that pin must equal the runner's ACTUAL bytes. A stale/wrong pin — which
  // would let the root run a runner the reviewer never saw — is RED. This is the
  // same value the root checks at runtime and verify-bundle's MANIFEST records.
  const pin = rootSrc.match(/RUNNER_SHA256\s*=\s*"([0-9a-f]{64})"/);
  if (!pin) fail(G, `${ROOT_REL} does not pin the inner runner sha256 (RUNNER_SHA256 = "<64 hex>")`);
  else if (pin[1] !== runnerSha) fail(G, `${ROOT_REL} RUNNER_SHA256 pin (${pin[1]}) != actual ${RUNNER_REL} sha256 (${runnerSha}); the pin is stale or the runner was tampered`);

  // The root must read the runner's bytes, sha256 them, fail-closed on a mismatch,
  // and spawn THAT same file — verify-path ≡ exec-path (comment-stripped source, so
  // a description cannot satisfy it).
  if (!/readFileSync\s*\(\s*RUNNER_PATH\b/.test(rootCode)) fail(G, `${ROOT_REL} does not read the inner runner bytes (readFileSync(RUNNER_PATH))`);
  if (!/createHash\s*\(\s*["']sha256["']\s*\)/.test(rootCode)) fail(G, `${ROOT_REL} does not sha256 the runner bytes`);
  if (!/!==\s*RUNNER_SHA256\s*\)\s*\{[\s\S]*?process\.exit/.test(rootCode)) fail(G, `${ROOT_REL} does not fail-closed (process.exit) on a runner sha mismatch`);
  if (!/spawnSync\s*\(\s*process\.execPath\s*,\s*\[\s*RUNNER_PATH\s*\]/.test(rootCode)) fail(G, `${ROOT_REL} does not spawn the pinned runner (spawnSync(process.execPath, [RUNNER_PATH]))`);

  // The canonical acceptance token is emitted ONLY by the root, ONLY after the
  // runner spawn's exit status is checked; the runner must never emit it, and the
  // root must not carry the child-proof observer logic (that lives in the runner).
  if (!rootSrc.includes(CANON)) fail(G, `${ROOT_REL} does not emit the canonical acceptance token "${CANON}"`);
  if (!/result\.status[\s\S]*?ALL QUALITY GATES PASSED/.test(rootCode)) fail(G, `${ROOT_REL} emits the canonical token without first gating on the runner spawn's exit status`);
  if (/runChildProofStage/.test(rootCode)) fail(G, `${ROOT_REL} contains child-proof observer logic (runChildProofStage); the observer must live only in ${RUNNER_REL}`);
  if (runnerCode.includes(CANON)) fail(G, `${RUNNER_REL} emits the canonical acceptance token "${CANON}" in code; only the trust root may emit it (comments explaining the discipline are fine)`);

  if (!failures.some((e) => e.startsWith(`${G}:`))) ok(G);
}

function gateSecretsAndPins() {
  const ignoredFiles = new Set((spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  }).stdout ?? "").split(/\r?\n/u).map((path) => path.replaceAll("\\", "/")).filter(Boolean));
  const files = walk(".").filter((path) => !path.startsWith(".git/")
    && !ignoredFiles.has(path)
    && path !== "tools/quality-gate.mjs"
    && path !== "tools/proposed/quality-gate.mjs"
    && ![".png", ".jpg", ".jar"].includes(extname(path)));
  // Cover both bare assignments and rendered JSON/YAML objects. The reference-value
  // predicate keeps committed templates/interpolations out of the detector while a
  // literal credential in a quoted JSON key remains a hard failure.
  const quotedKeywordRule = /["']?(password|passwd|secret|api[_-]?key|token)["']?\s*[:=]\s*["']([A-Za-z0-9+/=_-]{12,})["']/i;
  const isReferenceValue = (value) => /^__[A-Z0-9_]+__$/.test(value) || /\$\{|\$\(|\$[A-Za-z_]/.test(value);
  const secretRules = [
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /(?<!example_|dummy_)(password|secret|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{12,}/i,
    quotedKeywordRule,
  ];
  for (const file of files) {
    let text; try { text = read(file); } catch { continue; }
    for (const rule of secretRules) {
      const globalRule = new RegExp(rule.source, rule.flags.includes("g") ? rule.flags : `${rule.flags}g`);
      for (const match of text.matchAll(globalRule)) {
        const candidate = match[2] ?? match[0];
        if (rule === quotedKeywordRule && isReferenceValue(candidate)) continue;
        fail("SUPPLY_CHAIN", `${file} resembles a committed secret`);
      }
    }
  }
  const pkg = json("frontend/package.json");
  for (const [name, version] of Object.entries({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })) {
    if (/^[~^*]|latest|next/.test(version)) fail("SUPPLY_CHAIN", `${name} is not exactly pinned: ${version}`);
  }
  if (!failures.some((entry) => entry.startsWith("SUPPLY_CHAIN:"))) ok("SUPPLY_CHAIN");
}

function gateAutomation() {
  const workflow = read(".github/workflows/quality-gates.yml");
  if (/pull_request_target\s*:/.test(workflow)) fail("AUTOMATION", "pull_request_target is forbidden for untrusted code");
  if (/continue-on-error:\s*true/.test(workflow)) fail("AUTOMATION", "mandatory jobs cannot continue on error");
  for (const match of workflow.matchAll(/uses:\s*([^\s]+)@([^\s]+)/g)) {
    if (!/^[a-f0-9]{40}$/.test(match[2])) fail("AUTOMATION", `GitHub Action is not SHA-pinned: ${match[0]}`);
  }
  // Audit-6, requirement 6: all SEVEN mandatory CI jobs (the prior version
  // only checked four, silently allowing probes/compose-smoke/e2e to be
  // dropped from the workflow without this gate noticing).
  ["policy:", "backend:", "database:", "probes:", "containers:", "compose-smoke:", "e2e:"]
    .filter((job) => !workflow.includes(job)).forEach((job) => fail("AUTOMATION", `mandatory CI job missing: ${job}`));
  // Audit-6, requirement 6: the exact mandatory run-commands each job must
  // invoke — guards against a job kept for appearances while its real command
  // is quietly weakened or removed.
  [
    "node tools/quality-gate.mjs",
    "node tools/probe-runner.mjs",
    "node tools/probe-concurrency.mjs",
    "node tools/e2e-phase1.mjs",
    "-f database/verify-invariants.sql",
  ].filter((command) => !workflow.includes(command)).forEach((command) => fail("AUTOMATION", `mandatory CI run-command missing: ${command}`));
  const claude = json(".claude/settings.json");
  for (const event of ["PreToolUse", "PostToolUse", "Stop"]) {
    if (!(claude.hooks?.[event]?.length > 0)) fail("AUTOMATION", `Claude mechanical hook missing: ${event}`);
  }
  if (!existsSync(join(root, ".claude/hooks/pre-tool.mjs")) || !existsSync(join(root, ".claude/hooks/stop-gate.mjs"))) fail("AUTOMATION", "Claude hook implementation missing");
  if (!failures.some((entry) => entry.startsWith("AUTOMATION:"))) ok("AUTOMATION");
}

gateRepositoryShape();
gateArchitecture();
gateAtomicMutation();
gateContracts();
gateGenerated();
gateConfiguration();
gateFrontend();
gateDatabase();
gateContainers();
gateSecretsAndPins();
gateAutomation();
gateGit();
gateInstallJournal();
gateHookIntegrity();
gateMandatoryStagesPresent();
gateNumericBoundaryWired();
gateChildProofObservation();
gateDeliveryUpgradeWired();
gateBarrierWired();
gateAckRecoveryWired();
gateBoundedGcBarrierWired();
gatePresentationAcceptanceWired();
gatePresentationUpgradeWired();
gateOpsV39UpgradeWired();
gateDeliveryV34UpgradeWired();
gateDeliveryV40UpgradeWired();
if (RELEASE) gateCapacityWired();
gateChildProofForgeryEvidence();
gateExternalTrustRoot();

for (const gate of pass) console.log(`PASS ${gate}`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`\n${failures.length} quality gate violation(s).`);
  process.exit(1);
}
console.log(`\n${pass.length} policy-as-code gates passed.`);
