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
// The proposed files are a SINGLE install unit: settings.json (absolute hook
// commands), pre-tool.mjs (extended protection set), full-gate.mjs (serialize-only
// lock + probes stage + E2E stage) and this quality-gate.mjs (absolute-command
// HOOK_INTEGRITY + mandatory-stage tripwire). Copying only a subset leaves
// HOOK_INTEGRITY or MANDATORY_STAGES red — that is the intended tripwire.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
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

function gateHookIntegrity() {
  const preTool = read(".claude/hooks/pre-tool.mjs");
  // The proposed pre-tool.mjs extends the frozen set with the E2E scenario, the
  // checksum tool, verify-invariants and (audit-5) the role-aware probes, so
  // require those markers too.
  ["PROTECTED_PATHS", "tools/quality-gate.mjs", "tools/full-gate.mjs", "tools/render-contracts.mjs",
   "tools/e2e-phase1.mjs", "tools/migration-checksum.mjs", "database/verify-invariants.sql",
   "tools/probes-v14.sql", "tools/probe-runner.mjs", "tools/probe-concurrency.mjs",
   ".claude/settings.json", ".claude/hooks/", "checksums.json"]
    .filter((marker) => !preTool.includes(marker))
    .forEach((marker) => fail("HOOK_INTEGRITY", `pre-tool.mjs is missing the protection marker: ${marker}`));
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

function gateMandatoryStagesPresent() {
  const fullGate = read("tools/full-gate.mjs");
  const requiredSpawnTargets = ["tools/e2e-phase1.mjs", "tools/probe-runner.mjs", "tools/probe-concurrency.mjs"];
  for (const target of requiredSpawnTargets) {
    const filename = target.split("/").pop();
    if (!spawnsAsSubprocess(fullGate, filename)) {
      fail("MANDATORY_STAGES", `tools/full-gate.mjs does not spawn ${target} as a real subprocess target`);
    }
  }
  if (!failures.some((entry) => entry.startsWith("MANDATORY_STAGES:"))) ok("MANDATORY_STAGES");
}

function gateSecretsAndPins() {
  const files = walk(".").filter((path) => !path.startsWith(".git/") && ![".png", ".jpg", ".jar"].includes(extname(path)));
  const secretRules = [
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /(?<!example_|dummy_)(password|secret|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{12,}/i
  ];
  for (const file of files) {
    if (file === "tools/quality-gate.mjs") continue;
    let text; try { text = read(file); } catch { continue; }
    secretRules.filter((rule) => rule.test(text)).forEach(() => fail("SUPPLY_CHAIN", `${file} resembles a committed secret`));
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
  ["policy:", "backend:", "database:", "containers:"]
    .filter((job) => !workflow.includes(job)).forEach((job) => fail("AUTOMATION", `mandatory CI job missing: ${job}`));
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
gateHookIntegrity();
gateMandatoryStagesPresent();

for (const gate of pass) console.log(`PASS ${gate}`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`\n${failures.length} quality gate violation(s).`);
  process.exit(1);
}
console.log(`\n${pass.length} policy-as-code gates passed.`);
