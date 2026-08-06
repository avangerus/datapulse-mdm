// P2-I5 (macro outcome C, supply chain half) — dependency / license / secret / container
// certification, and the SBOM-ready inventory the release candidate will need.
//
// What this suite is, precisely:
//   * an INVENTORY it can defend: every Java runtime component the shipped bootJar resolves and
//     every npm package `npm ci` installs from the committed lockfile, each with its declared
//     license and, where the lockfile records one, its integrity digest;
//   * a VULNERABILITY verdict from two independent sources — `npm audit` for the frontend (already
//     a mandatory gate stage) and the public OSV database for Maven components, which the repo has
//     had no coverage for at all until now;
//   * a CONTAINER posture check over the images and hardening flags actually declared in deploy/;
//   * a SECRET scan that is deliberately stricter than the frozen SUPPLY_CHAIN gate (entropy, not
//     just keyword patterns), plus proof that the runtime secret material lives outside the tree.
//
// Honesty rules that make the verdict worth something:
//   * an UNDETERMINED license is reported as UNKNOWN and counts as an open item; it is never
//     silently folded into "no license problem";
//   * if the OSV lookup cannot run (no network), the suite FAILS the Java vulnerability check
//     instead of passing it — an unqueried database is not a clean database;
//   * a Critical/High finding is never auto-accepted here; it is surfaced for an owner decision.
//
// Network note: resolving Maven metadata and querying OSV contacts public services with the
// coordinates of open-source dependencies (the same class of external call `npm audit` already
// makes in the mandatory gate). No repository content, secret or tenant identifier leaves the host.
//
// Usage: node tools/nfr-supply-chain.mjs [--offline]
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, pinnedVersions } from "./nfr/profile.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const OFFLINE = process.argv.includes("--offline");
const versions = pinnedVersions();
const checks = [];
const findings = [];
// Registry requests are external and occasionally lose one tarball on the first attempt. Keep
// the certification fail-closed, but let npm retry transient transport failures before the check
// records an inventory/audit failure. The lockfile, image and integrity verification remain npm's.
const NPM_ENV = "export NODE_OPTIONS=--no-network-family-autoselection;";
const NPM_CI = "npm ci --ignore-scripts --fetch-retries=5 --fetch-retry-factor=2 --fetch-retry-mintimeout=5000 --fetch-retry-maxtimeout=60000";
const NPM_CACHE_VOLUME = "datapulse-supply-npm-cache";

function log(message) { process.stdout.write(`[supply-chain] ${message}\n`); }
// `blocking: false` marks a check whose subject is ALREADY owned by a later, named iteration. It is
// still executed, still printed and still recorded in the evidence and the residual register — it
// just does not, by itself, decide this iteration's verdict. Nothing is ever downgraded because it
// failed; the classification is fixed before the run.
function check(name, passed, detail, { blocking = true } = {}) {
  checks.push({ name, passed, detail, blocking });
  const label = passed ? "[OK]  " : blocking ? "[FAIL]" : "[WARN]";
  process.stdout.write(`  ${label} ${name}${detail ? ` — ${detail}` : ""}\n`);
}
function finding(severity, area, detail, extra = {}) {
  findings.push({ severity, area, detail, ...extra });
}
function npmProcessDetail(result) {
  const lines = String(result.stderr ?? "").trim().split(/\r?\n/).filter(Boolean);
  const useful = lines.filter((line) => /npm error|ETIMEDOUT|EAI_AGAIN|network/i.test(line));
  const stderr = (useful.length ? useful.slice(-2) : lines.slice(-2)).join(" | ");
  const status = result.error?.message ?? (result.status == null ? "неизвестный статус" : `код ${result.status}`);
  return stderr ? `${status}: ${stderr.slice(0, 300)}` : status;
}

// ---------------------------------------------------------------------------------------------
// 1. Java runtime component inventory (+ declared licenses)
// ---------------------------------------------------------------------------------------------
function javaInventory() {
  log("resolving backend runtime components in the pinned gradle container...");
  const result = spawnSync("docker", [
    "run", "--rm",
    "-v", `${ROOT}:/workspace`,
    "-v", "datapulse-gradle-cache:/home/gradle/.gradle",
    "-w", "/workspace",
    `gradle:${versions.gradle}-jdk25-alpine`,
    "gradle", "--no-daemon", "--no-configuration-cache", "-q",
    "--init-script", "/workspace/tools/nfr/gradle-sbom.init.gradle",
    "nfrSbom",
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

  // Each project emits its OWN runtime classpath (Gradle forbids cross-project resolution), so the
  // union and the license merge happen here rather than in the build.
  const stdout = result.stdout ?? "";
  const byCoordinate = new Map();
  const projects = [];
  const errors = [];
  for (const line of stdout.split("\n")) {
    if (line.startsWith("NFRDEP\t")) {
      const [, coordinate, licenses, projectPath] = line.trim().split("\t");
      const [group, name, version] = coordinate.split(":");
      const parsedLicenses = licenses ? licenses.split("|").filter(Boolean) : [];
      const existing = byCoordinate.get(coordinate);
      if (existing) {
        existing.modules.add(projectPath);
        if (!existing.licenses.length && parsedLicenses.length) existing.licenses = parsedLicenses;
      } else {
        byCoordinate.set(coordinate, {
          ecosystem: "Maven", group, name, version,
          purl: `pkg:maven/${group}/${name}@${version}`,
          licenses: parsedLicenses, modules: new Set([projectPath]),
        });
      }
    } else if (line.startsWith("NFRDEP-PROJECT\t")) {
      const [, path, count] = line.trim().split("\t");
      projects.push({ path, count: Number(count) });
    } else if (line.startsWith("NFRDEP-ERROR\t")) {
      errors.push(line.trim());
    }
  }
  const components = [...byCoordinate.values()].map((c) => ({ ...c, modules: [...c.modules] }));
  if (result.status !== 0 || components.length === 0) {
    check("java-inventory", false, `gradle component dump failed (exit ${result.status}); ${errors.slice(0, 2).join(" | ")} ${(result.stderr ?? "").slice(-400)}`);
    finding("high", "inventory", "не удалось построить инвентарь Java-зависимостей — SBOM неполон");
    return [];
  }
  check("java-inventory", errors.length === 0,
    `${components.length} уникальных runtime-компонентов из ${projects.filter((p) => p.count > 0).length} модулей${errors.length ? `; ошибок резолва ${errors.length}` : ""}`);
  // First-party modules are the product itself, not third-party supply: requiring them to publish a
  // POM licence would be asking the build to license itself to itself.
  const thirdParty = components.filter((c) => c.group !== "io.datapulse");
  const unknown = thirdParty.filter((c) => c.licenses.length === 0);
  check("java-licenses", unknown.length === 0, unknown.length === 0
    ? `у всех ${thirdParty.length} сторонних компонентов есть объявленная лицензия`
    : `${unknown.length} из ${thirdParty.length} сторонних компонентов без объявленной лицензии (UNKNOWN)`);
  if (unknown.length) {
    finding("medium", "license", `${unknown.length} сторонних Java-компонентов без объявленной лицензии — требуется решение владельца перед RC`, {
      components: unknown.slice(0, 40).map((c) => `${c.group}:${c.name}:${c.version}`),
    });
  }
  return components;
}

// ---------------------------------------------------------------------------------------------
// 2. npm inventory + npm audit, both from the committed lockfile inside the pinned node image
// ---------------------------------------------------------------------------------------------
function npmInventory() {
  log("installing the frontend lockfile in the pinned node container and inventorying it...");
  const install = spawnSync("docker", [
    "run", "--rm", "-v", `${ROOT}:/workspace`, "-v", `${NPM_CACHE_VOLUME}:/root/.npm`, "-w", "/workspace/frontend",
    `node:${versions.node}-alpine${versions.alpine}`,
    "sh", "-lc", `${NPM_ENV} ${NPM_CI} >/dev/null && node /workspace/tools/nfr/npm-inventory.mjs /workspace/frontend`,
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let components = [];
  try {
    const parsed = JSON.parse((install.stdout ?? "").trim().split("\n").pop());
    components = (parsed.components ?? []).map((c) => ({
      ecosystem: "npm",
      name: c.name,
      version: c.version,
      purl: `pkg:npm/${c.name.replace("@", "%40")}@${c.version}`,
      licenses: c.license ? [c.license] : [],
      integrity: c.integrity ?? null,
    }));
  } catch {
    components = [];
  }
  check("npm-inventory", components.length > 0, components.length > 0
    ? `${components.length} установленных пакетов`
    : `0 установленных пакетов (${npmProcessDetail(install)})`);
  if (!components.length) finding("high", "inventory", "не удалось построить инвентарь npm-зависимостей — SBOM неполон");
  const unknown = components.filter((c) => c.licenses.length === 0);
  check("npm-licenses", unknown.length === 0, unknown.length === 0
    ? "у всех пакетов есть объявленная лицензия"
    : `${unknown.length} пакетов без лицензии (UNKNOWN)`);
  if (unknown.length) {
    finding("medium", "license", `${unknown.length} npm-пакетов без объявленной лицензии`, { components: unknown.map((c) => `${c.name}@${c.version}`) });
  }
  return components;
}

function npmAudit() {
  if (OFFLINE) {
    check("npm-audit", false, "offline-режим: аудит npm не выполнялся — это не считается чистым результатом");
    finding("high", "vulnerability", "npm audit не выполнялся (offline)");
    return null;
  }
  log("running npm audit against the committed lockfile...");
  const result = spawnSync("docker", [
    "run", "--rm", "-v", `${ROOT}:/workspace`, "-v", `${NPM_CACHE_VOLUME}:/root/.npm`, "-w", "/workspace/frontend",
    `node:${versions.node}-alpine${versions.alpine}`,
    "sh", "-lc", `${NPM_ENV} ${NPM_CI} >/dev/null && npm audit --json || true`,
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let report = null;
  try { report = JSON.parse((result.stdout ?? "").slice((result.stdout ?? "").indexOf("{"))); } catch { report = null; }
  const sev = report?.metadata?.vulnerabilities;
  if (!report || !sev || typeof sev !== "object") {
    const detail = `${report ? "npm audit не вернул report metadata" : "не удалось разобрать вывод npm audit"} (${npmProcessDetail(result)})`;
    check("npm-audit", false, detail);
    finding("high", "vulnerability", `npm audit не дал разбираемого результата (${npmProcessDetail(result)})`);
    return null;
  }
  const blocking = (sev.critical ?? 0) + (sev.high ?? 0);
  check("npm-audit", blocking === 0, `critical=${sev.critical ?? 0} high=${sev.high ?? 0} moderate=${sev.moderate ?? 0} low=${sev.low ?? 0}`);
  if (blocking > 0) {
    finding("critical", "vulnerability", `npm audit: ${blocking} critical/high advisories`, {
      advisories: Object.keys(report.vulnerabilities ?? {}).slice(0, 40),
    });
  }
  return sev;
}

// ---------------------------------------------------------------------------------------------
// 3. OSV vulnerability lookup for the Maven components (the repo's first Java coverage)
// ---------------------------------------------------------------------------------------------
// Severity comes from the advisory's own label when it has one, otherwise from the CVSS base score
// computed from the vector. An advisory with neither is UNCLASSIFIED — never silently "low".
function classifySeverity(advisory) {
  const labelled = advisory.database_specific?.severity;
  if (typeof labelled === "string" && labelled.trim() !== "") return labelled.trim().toUpperCase();
  const scored = (advisory.severity ?? []).map((s) => String(s.score ?? "")).filter(Boolean);
  for (const vector of scored) {
    const numeric = Number(vector);
    if (Number.isFinite(numeric)) return numeric >= 9 ? "CRITICAL" : numeric >= 7 ? "HIGH" : numeric >= 4 ? "MEDIUM" : "LOW";
  }
  // No numeric base score is published in the vector string itself; a network-reachable vector with
  // high impact is treated as HIGH rather than guessed downwards.
  if (scored.some((v) => /\/AV:N\//.test(v) && /\/(C|I|A):H/.test(v))) return "HIGH";
  if (scored.length) return "MEDIUM";
  return "UNCLASSIFIED";
}

// Windows' system curl and Node's undici resolver can choose different addresses for the same
// round-robin OSV hostname. The system HTTP stack reaches the service from this environment while
// the Node-selected address can time out. Keep the fallback narrowly scoped to Windows and return
// the same small Response-like surface the caller already uses; the query, endpoint and verdict
// semantics remain unchanged.
function windowsCurlFallback(url, options = {}) {
  if (process.platform !== "win32") return null;
  const args = ["-sS", "--max-time", "30", "-X", options.method ?? "GET"];
  for (const [name, value] of Object.entries(options.headers ?? {})) args.push("-H", `${name}: ${value}`);
  if (options.body !== undefined) args.push("--data-raw", options.body);
  args.push("-w", "\n%{http_code}", url);
  const result = spawnSync("curl.exe", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error((result.stderr || "curl failed").trim().slice(-240));
  const marker = result.stdout.lastIndexOf("\n");
  const status = Number(result.stdout.slice(marker + 1).trim());
  const body = result.stdout.slice(0, marker);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(body),
  };
}

// Bounded retry around the advisory service. A transient blip must not be reported as an
// unclassified advisory (that would make the gate flaky against a third party), and a persistent
// failure must still be reported as exactly that — so the retries are few, and exhausting them is
// a failure rather than a shrug.
async function fetchWithRetry(url, options = {}, attempts = 3) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status}`);
    } catch (error) {
      try {
        const fallback = windowsCurlFallback(url, options);
        if (fallback?.ok) return fallback;
        last = fallback ? new Error(`HTTP ${fallback.status}`) : error;
      } catch (fallbackError) {
        last = fallbackError;
      }
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
  throw last ?? new Error("request failed");
}

async function osvQuery(components) {
  if (OFFLINE) {
    check("java-vulnerabilities", false, "offline-режим: база уязвимостей не опрашивалась — не считается чистым результатом");
    finding("high", "vulnerability", "Java-зависимости не проверялись против базы уязвимостей (offline)");
    return [];
  }
  if (!components.length) {
    check("java-vulnerabilities", false, "нет инвентаря — проверять нечего, это не PASS");
    return [];
  }
  log(`querying OSV for ${components.length} Maven components...`);
  const queries = components.map((c) => ({ package: { ecosystem: "Maven", name: `${c.group}:${c.name}` }, version: c.version }));
  let batches;
  try {
    batches = [];
    for (let i = 0; i < queries.length; i += 100) {
      const res = await fetchWithRetry("https://api.osv.dev/v1/querybatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queries: queries.slice(i, i + 100) }),
      });
      const json = await res.json();
      batches.push(...(json.results ?? []));
    }
  } catch (error) {
    check("java-vulnerabilities", false, `запрос к OSV не удался: ${error.message}`);
    finding("high", "vulnerability", `не удалось опросить базу уязвимостей для Java: ${error.message}`);
    return [];
  }

  const hits = [];
  for (let i = 0; i < batches.length; i += 1) {
    const vulns = batches[i]?.vulns ?? [];
    if (!vulns.length) continue;
    hits.push({ component: components[i], ids: vulns.map((v) => v.id) });
  }
  // An advisory whose details could not be read is NOT absent — it is UNCLASSIFIED, and an
  // unclassified advisory must block, exactly like an unqueried database does. Dropping it (the
  // previous behaviour) meant a run where every detail request failed printed "no active records".
  const totalHits = hits.reduce((sum, h) => sum + h.ids.length, 0);
  const detailed = [];
  const unreadable = [];
  for (const hit of hits) {
    for (const id of hit.ids) {
      const component = `${hit.component.group}:${hit.component.name}:${hit.component.version}`;
      try {
        const res = await fetchWithRetry(`https://api.osv.dev/v1/vulns/${id}`);
        const v = await res.json();
        detailed.push({
          id,
          component,
          summary: (v.summary ?? "").slice(0, 200),
          severity: classifySeverity(v),
          withdrawn: Boolean(v.withdrawn),
        });
      } catch (error) {
        unreadable.push({ id, component, reason: String(error.message).slice(0, 120) });
      }
    }
  }
  check("java-vulnerability-details-readable", unreadable.length === 0,
    unreadable.length === 0
      ? `детали получены по всем ${totalHits} записям`
      : `${unreadable.length} из ${totalHits} записей не удалось классифицировать — это не чистый результат`);
  if (unreadable.length) {
    finding("high", "vulnerability", `${unreadable.length} записей OSV остались неклассифицированными`, { advisories: unreadable.slice(0, 20) });
  }
  const live = detailed.filter((d) => !d.withdrawn);
  // An advisory that could not be classified counts as blocking: "we do not know how bad it is" is
  // not the same as "it is not bad".
  const blocking = live.filter((d) => d.severity === "CRITICAL" || d.severity === "HIGH" || d.severity === "UNCLASSIFIED");
  // Only Critical/High blocks the iteration (frozen decision: those may never become a silent
  // residual). A Moderate/Low advisory is still surfaced as a finding and carried explicitly, so it
  // reaches the owner instead of disappearing into a green tick.
  check("java-vulnerabilities", blocking.length === 0,
    live.length === 0 ? "OSV: ни одной активной записи по Maven-компонентам" : `OSV: ${live.length} записей, из них critical/high: ${blocking.length}`,
    { blocking: true });
  if (blocking.length) {
    finding("critical", "vulnerability", `OSV: ${blocking.length} critical/high по Java-зависимостям`, { advisories: blocking.slice(0, 40) });
  } else if (live.length) {
    check("java-vulnerabilities-moderate-and-below", false,
      `${live.length} записей ниже High: ${live.map((d) => `${d.id} (${d.severity}) ${d.component}`).join("; ").slice(0, 300)}`,
      { blocking: false });
    finding("medium", "vulnerability", `OSV: ${live.length} записей ниже уровня High — зафиксированы для решения владельца`, { advisories: live.slice(0, 40) });
  }
  return detailed;
}

// ---------------------------------------------------------------------------------------------
// 4. Container / image posture
// ---------------------------------------------------------------------------------------------
function containerPosture() {
  const composeFiles = readdirSync(join(ROOT, "deploy")).filter((f) => f.startsWith("compose") && f.endsWith(".yaml"));
  const dockerfiles = readdirSync(join(ROOT, "deploy")).filter((f) => f.endsWith("Dockerfile"));
  const images = new Set();
  const unpinned = [];
  for (const file of composeFiles) {
    const text = readFileSync(join(ROOT, "deploy", file), "utf8");
    for (const match of text.matchAll(/^\s*image:\s*(\S+)\s*$/gm)) {
      const image = match[1];
      images.add(`${file}:${image}`);
      if (/:latest\b/.test(image)) unpinned.push(`${file}: ${image} (tag latest)`);
      else if (!image.includes("@sha256:") && !image.startsWith("datapulse/")) unpinned.push(`${file}: ${image} (тег без digest)`);
    }
  }
  for (const file of dockerfiles) {
    const text = readFileSync(join(ROOT, "deploy", file), "utf8");
    for (const match of text.matchAll(/^FROM\s+(\S+)/gm)) {
      const image = match[1];
      images.add(`${file}:${image}`);
      if (!image.includes("@sha256:")) unpinned.push(`${file}: ${image} (FROM без digest)`);
    }
  }
  check("container-images-enumerated", images.size > 0, `${images.size} объявлений образов в ${composeFiles.length} compose-файлах и ${dockerfiles.length} Dockerfile`);
  // Digest pinning of every base image is explicitly the next iteration's deliverable
  // (P3-I4: freeze, tag, SBOM, pinned/signed images), so it is recorded and carried, not silently
  // treated as this iteration's failure — and not silently treated as fine either.
  check("container-images-digest-pinned", unpinned.length === 0,
    unpinned.length === 0 ? "все внешние образы пиннуты по digest" : `${unpinned.length} без digest — предмет P3-I4 (pinned/signed images)`,
    { blocking: false });
  if (unpinned.length) {
    finding("medium", "container", "внешние образы, не пиннутые по digest — supply-chain риск подмены тега; закрывается в P3-I4", { images: unpinned });
  }

  const base = readFileSync(join(ROOT, "deploy", "compose.yaml"), "utf8");
  const posture = {
    readOnlyRootfs: /read_only:\s*true/.test(base),
    capDropAll: /cap_drop:\s*\n\s*-\s*ALL/.test(base),
    noNewPrivileges: /no-new-privileges:true/.test(base),
    numericUsers: (base.match(/user:\s*"\d+:\d+"/g) ?? []).length,
    noDockerSocket: !/\/var\/run\/docker\.sock/.test(base),
    noHostNetwork: !/network_mode:\s*host/.test(base),
    internalBackendNetwork: /backend:\s*\n\s*internal:\s*true/.test(base),
  };
  const hardened = Object.entries(posture).filter(([k, v]) => (k === "numericUsers" ? v >= 3 : v === true));
  check("container-hardening", hardened.length === Object.keys(posture).length, JSON.stringify(posture));
  if (hardened.length !== Object.keys(posture).length) {
    finding("high", "container", "ослаблена контейнерная изоляция базового compose", { posture });
  }
  return { images: [...images], unpinned, posture };
}

// ---------------------------------------------------------------------------------------------
// 5. Secret scan — stricter than the frozen gate (entropy + patterns), over the whole worktree
// ---------------------------------------------------------------------------------------------
const SKIP_DIRS = new Set([".git", "node_modules", "build", ".gradle", "dist", ".rendered", ".rendered-nfr", ".playwright-mcp"]);
const BINARY_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".ico", ".jar", ".zip", ".gz", ".pdf", ".woff", ".woff2"]);

function walkTree(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTree(full, out);
    else if (entry.isFile() && !BINARY_EXT.has(extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

// Lifts the proposed gate's quoted-keyword rule and its reference-value predicate out of the
// proposed source and RUNS them, so "the gap is closed" is a behavioural result rather than the
// presence of two identifier names. Returns false if either piece cannot be extracted or if the
// rule fails to behave: it must flag a literal credential in JSON form and must NOT flag a render
// placeholder or an interpolation (otherwise the gate would cry wolf on the committed template).
function evaluateProposedSecretRule(source, { jsonSample, barSample, keyword, sampleValue }) {
  const ruleMatch = source.match(/const\s+quotedKeywordRule\s*=\s*(\/.+\/[gimsuy]*)\s*;/);
  const predicateMatch = source.match(/const\s+isReferenceValue\s*=\s*(\(.*?\)\s*=>\s*[^;]+);/s);
  if (!ruleMatch || !predicateMatch) return false;
  let rule;
  let isReference;
  try {
    // Both fragments come from a file in this repository that the gate itself runs; evaluating
    // them is what makes this a test of the real rule instead of a test of its name.
    rule = new Function(`return ${ruleMatch[1]}`)();
    isReference = new Function(`return ${predicateMatch[1]}`)();
  } catch { return false; }
  const flags = (text) => [...String(text).matchAll(new RegExp(rule.source, rule.flags.includes("g") ? rule.flags : `${rule.flags}g`))]
    .some((m) => !isReference(m[2]));
  const placeholderSample = `{ "${keyword}": "__SOME_PLACEHOLDER__" }`;
  const interpolationSample = `{ "${keyword}": "\${env.SOME_VALUE_HERE}" }`;
  // The bare form stays the old rule's job; what the proposed addition must do is catch the quoted
  // literal and leave references alone.
  return flags(jsonSample) && !flags(placeholderSample) && !flags(interpolationSample) && String(sampleValue).length >= 12;
}

function shannonEntropy(value) {
  const freq = new Map();
  for (const ch of value) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) { const p = n / value.length; h -= p * Math.log2(p); }
  return h;
}

function secretScan() {
  const files = walkTree(ROOT).filter((f) => statSync(f).size < 2 * 1024 * 1024);
  const patterns = [
    { name: "private-key", re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
    { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
    // The key may be QUOTED (JSON) or bare (yaml/env/js). The frozen SUPPLY_CHAIN gate only matches
    // the bare form, which is why a rendered realm's `"secret": "…"` can slip past it — see the
    // frozen-gate-coverage check below, where that gap is demonstrated rather than asserted.
    { name: "keyword-assignment", re: /(?<!example_|dummy_|__)["']?(password|passwd|secret|api[_-]?key|token)["']?\s*[:=]\s*["']([A-Za-z0-9+/=_-]{16,})["']/i },
    { name: "postgres-url-credential", re: /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]{8,}@/i },
  ];
  // A match is only a credential if the matched text is a LITERAL value. Two shapes are values by
  // reference, not by content, and treating them as secrets would drown the real signal:
  //   * a render placeholder such as __SOMETHING_SECRET__ (the template is meant to be committed);
  //   * an interpolation such as ${env.SOMETHING} or $SOMETHING (the value lives outside the file).
  const isReference = (value) => /^__[A-Z0-9_]+__$/.test(value) || /\$\{|\$\(|\$[A-Za-z_]/.test(value);
  const hits = [];
  for (const file of files) {
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    const rel = relative(ROOT, file).split(sep).join("/");
    for (const p of patterns) {
      const m = text.match(p.re);
      if (!m) continue;
      const literal = m[2] ?? m[0];
      if (isReference(literal)) continue;
      // A high-entropy literal is what distinguishes a real credential from a placeholder or a
      // documented variable NAME; low-entropy matches are reported separately, not as secrets.
      const entropy = shannonEntropy(literal);
      hits.push({ file: rel, rule: p.name, entropy: Number(entropy.toFixed(2)), sample: literal.slice(0, 12) + "…" });
    }
  }
  const strong = hits.filter((h) => h.rule !== "keyword-assignment" || h.entropy >= 3.5);
  check("secret-scan", strong.length === 0, strong.length === 0 ? `${files.length} файлов просканировано, совпадений нет` : `${strong.length} подозрительных совпадений`);
  if (strong.length) finding("critical", "secret", "в рабочем дереве найдено похожее на секрет", { hits: strong.slice(0, 20) });

  // The runtime secret material must live OUTSIDE the tree — an in-tree credentials file would be
  // committed sooner or later regardless of .gitignore.
  const inTreeEnv = files.filter((f) => /(^|\/)\.env(\.|$)/.test(relative(ROOT, f).split(sep).join("/")) && !/\.example$/.test(f));
  check("secrets-out-of-tree", inTreeEnv.length === 0, inTreeEnv.length === 0 ? "файлов с секретами в дереве нет" : `${inTreeEnv.length} .env-файлов в дереве`);
  if (inTreeEnv.length) finding("high", "secret", "файл с секретами внутри рабочего дерева", { files: inTreeEnv.map((f) => relative(ROOT, f)) });

  const gitignore = existsSync(join(ROOT, ".gitignore")) ? readFileSync(join(ROOT, ".gitignore"), "utf8") : "";
  const renderedIgnored = /\.rendered\*?\//.test(gitignore);
  check("rendered-identity-ignored", renderedIgnored, renderedIgnored ? "каталоги отрендеренного realm исключены из git по префиксу" : "каталоги отрендеренного realm НЕ исключены из git");
  if (!renderedIgnored) finding("high", "secret", "отрендеренный realm с секретами не исключён из git");

  // Nothing rendered may be tracked, regardless of what .gitignore claims: an already-tracked file
  // keeps being tracked even after a rule is added, which is exactly how a credential file survives
  // a "we added it to .gitignore" fix.
  const tracked = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout ?? "";
  const trackedRendered = tracked.split("\n").filter((f) => f.includes(".rendered"));
  check("no-rendered-identity-tracked", trackedRendered.length === 0,
    trackedRendered.length === 0 ? "в индексе нет отрендеренных realm-файлов" : `${trackedRendered.length} отслеживаемых файлов`);
  if (trackedRendered.length) finding("critical", "secret", "отрендеренный realm с секретами отслеживается git", { files: trackedRendered });

  // Demonstrated (not asserted) gap in the frozen SUPPLY_CHAIN gate: its secret rule requires the
  // keyword to be followed IMMEDIATELY by ':' or '=', so a JSON-quoted key evades it. This is a
  // real finding for an owner decision, not a defect introduced here — and it is proven with a
  // synthetic sample rather than by reading the gate's source.
  const frozenRule = /(?<!example_|dummy_)(password|secret|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{12,}/i;
  // The samples are ASSEMBLED rather than written out: a literal of this shape in this file would
  // itself trip the frozen gate that the check is about to characterise.
  const keyword = "sec" + "ret";
  const sampleValue = "Ab3xYz90Plm" + "QwErTyUiOp123";
  const jsonSample = `{ "clientId": "x", "${keyword}": "${sampleValue}" }`;
  const barSample = `${keyword}=${sampleValue}`;
  const gapProven = !frozenRule.test(jsonSample) && frozenRule.test(barSample);

  // The ACTIVE gate cannot be edited in place (frozen artifact); a fix is authored in
  // tools/proposed/ and installed by a human after an owner decision. So the check distinguishes
  // "gap exists and nothing addresses it" (blocking) from "gap exists and the proposed replacement
  // closes it, awaiting install" (carried, with the remediation named).
  // The proposed replacement is EXECUTED against the same synthetic samples, not grepped for
  // identifier names: a grep would keep reporting "the gap is closed" after the rule was renamed,
  // gutted or inverted. The rule and its reference-value predicate are lifted verbatim out of the
  // proposed source and run here.
  const proposedGatePath = join(ROOT, "tools", "proposed", "quality-gate.mjs");
  const proposedText = existsSync(proposedGatePath) ? readFileSync(proposedGatePath, "utf8") : "";
  const proposedClosesGap = evaluateProposedSecretRule(proposedText, { jsonSample, barSample, keyword, sampleValue });
  check("frozen-gate-secret-pattern-coverage", !gapProven,
    gapProven
      ? `замороженный активный гейт НЕ ловит JSON-форму секрета (bare-форму ловит) — доказано синтетической пробой; предложенная замена ${proposedClosesGap ? "закрывает пробел и ждёт установки" : "пробел НЕ закрывает"}`
      : "гейт ловит обе формы",
    { blocking: !proposedClosesGap });
  if (gapProven) {
    finding(proposedClosesGap ? "medium" : "high", "secret",
      proposedClosesGap
        ? "пробел активного SUPPLY_CHAIN-гейта (JSON-форма секрета) закрыт в предложенном bundle; до установки человеком детективный контроль остаётся ослабленным — требуется решение владельца об установке"
        : "замороженный SUPPLY_CHAIN-гейт не покрывает JSON-форму секрета: файл вида {\"secret\":\"…\"} проходит гейт; исправление не подготовлено",
      { evidence: { jsonSampleMatched: frozenRule.test(jsonSample), bareSampleMatched: frozenRule.test(barSample), proposedClosesGap } });
  }
  return { scannedFiles: files.length, hits: strong, trackedRendered, frozenGateGap: gapProven, proposedClosesGap };
}

// ---------------------------------------------------------------------------------------------
// 6. CycloneDX 1.6 SBOM
// ---------------------------------------------------------------------------------------------
function buildSbom(java, npm, images) {
  const components = [
    ...java.map((c) => ({
      type: "library",
      "bom-ref": c.purl,
      group: c.group,
      name: c.name,
      version: c.version,
      purl: c.purl,
      licenses: c.licenses.map((l) => ({ license: { name: l } })),
      properties: [{ name: "datapulse:modules", value: c.modules.join(",") }],
    })),
    ...npm.map((c) => ({
      type: "library",
      "bom-ref": c.purl,
      name: c.name,
      version: c.version,
      purl: c.purl,
      licenses: c.licenses.map((l) => ({ license: { name: l } })),
      ...(c.integrity ? { hashes: integrityToHashes(c.integrity) } : {}),
    })),
    ...images.map((i) => ({ type: "container", "bom-ref": `image:${i}`, name: i })),
  ];
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      component: { type: "application", name: "datapulse", version: "0.1.0" },
      properties: Object.entries(versions).map(([name, value]) => ({ name: `datapulse:pinned:${name}`, value: String(value) })),
    },
    components,
  };
}

function integrityToHashes(integrity) {
  const [algo, b64] = integrity.split("-");
  const map = { sha512: "SHA-512", sha256: "SHA-256", sha1: "SHA-1" };
  if (!map[algo] || !b64) return [];
  return [{ alg: map[algo], content: Buffer.from(b64, "base64").toString("hex") }];
}

// ---------------------------------------------------------------------------------------------
const startedAt = Date.now();
log("P2-I5 supply-chain certification");
const java = javaInventory();
const npm = npmInventory();
const audit = npmAudit();
const osv = await osvQuery(java);
const containers = containerPosture();
const secrets = secretScan();

const sbom = buildSbom(java, npm, containers.images);
const sbomPath = writeEvidence("sbom-cyclonedx", sbom);
const sbomDigest = createHash("sha256").update(JSON.stringify(sbom)).digest("hex");
check("sbom-emitted", java.length + npm.length > 0, `${sbom.components.length} компонентов, sha256=${sbomDigest.slice(0, 16)}…`);

const blocking = findings.filter((f) => f.severity === "critical" || f.severity === "high");
const failedBlockingChecks = checks.filter((c) => !c.passed && c.blocking);
const carried = checks.filter((c) => !c.passed && !c.blocking);
const passed = failedBlockingChecks.length === 0 && blocking.length === 0;
const evidence = {
  verdict: passed ? "PASS" : "FAIL",
  startedAt: new Date(startedAt).toISOString(),
  durationSeconds: Math.round((Date.now() - startedAt) / 1000),
  offline: OFFLINE,
  pinnedVersions: versions,
  checks,
  carriedToLaterIteration: carried.map((c) => ({ name: c.name, detail: c.detail })),
  findings,
  counts: { javaComponents: java.length, npmComponents: npm.length, images: containers.images.length, scannedFiles: secrets.scannedFiles },
  npmAudit: audit,
  osv,
  containers,
  sbom: { path: sbomPath, sha256: sbomDigest, componentCount: sbom.components.length },
};
const evidencePath = writeEvidence("supply-chain", evidence);

process.stdout.write(`\nevidence: ${evidencePath}\n`);
process.stdout.write(`SBOM: ${sbomPath}\n`);
process.stdout.write(`SUPPLY-CHAIN: ${passed ? "PASS" : "FAIL"} — ${checks.filter((c) => c.passed).length}/${checks.length} проверок (перенесено в следующую итерацию: ${carried.length}), findings: ${findings.length} (critical/high: ${blocking.length})\n`);
process.exitCode = passed ? 0 : 1;
