// P3-I3-S1 — ABBA lock-order DISTINGUISHING ORACLE for Consumer Delivery (BLOCKER 2).
//
// Proves, on a throwaway postgres, that ONE fixed barrier choreography is a genuine
// counterexample: it is RED on V0026 (the old opposite lock order deadlocks) and GREEN on
// V0027 (the corrected single lock order), so a green G23 in tools/delivery-s1-acceptance.mjs
// actually demonstrates the fix rather than merely tolerating a serialized run.
//
// The two runtime functions take two per-subscription locks:
//   * the SHARED subscription serial lock  hashtextextended('<tenant>|delivery-snapshot|<sub>')
//   * begin_idempotent's per-key idem lock hashtextextended('<tenant>|idem|<key>')
// V0026 set_projection takes idem FIRST then the serial lock; build_delivery_snapshot takes the
// serial lock FIRST then idem — opposite orders (ABBA). V0027 makes set_projection take the
// serial lock FIRST too, so both commands acquire the two locks in ONE global order.
//
// The choreography (IDENTICAL for the red and green paths — same code, only the applied
// migration set and the seeded subscription differ):
//   1. A long-lived barrier session BEGINs and holds the subscription serial lock.
//   2. Fire build (new key); it takes the serial lock FIRST and blocks. Confirm via
//      pg_blocking_pids that build is blocked BY THE BARRIER and is the SOLE waiter (so it is
//      first in the lock queue).
//   3. Fire set-projection with the SAME key; confirm it is ALSO blocked by the barrier
//      (second in the queue). On V0026 it has by now already taken the idem lock; on V0027 it
//      has not (it is waiting for the same serial lock build waits for).
//   4. Only after BOTH wait-states are confirmed, release the barrier.
//   5. Collect both outcomes.
//      RED  (V0026): exactly one 40P01 deadlock (the ABBA closes) + one success, no 23505.
//      GREEN (V0027): exactly one success (build, first in queue) + one 23505 (the reused-key
//      loser at begin_idempotent), zero 40P01.
//
// Exit 0 on success, 1 on any failure. Self-contained; unique per-run container; bounded
// timeouts, finally-cleanup and a hard-kill watchdog. Usage: node tools/delivery-abba-oracle.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
// Unique per-run container name: two oracles (or a stale one) never collide, and this run's
// teardown (docker rm -f CN) can only ever remove ITS OWN container, never another's.
const CN = `delivery-abba-db-${randomUUID().slice(0, 8)}`;
const TENANT = "11111111-1111-1111-1111-111111111111";

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

// Every long-lived / concurrent psql child registers here so the bounded-timeout watchdog can
// force-kill ALL of them (releasing their advisory locks server-side when the backend dies).
const openChildren = new Set();

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
const asleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One-shot psql (seed / poll / control). ON_ERROR_STOP=1: a bad statement fails loudly.
function psql(sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}

function apply(file) {
  const p = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (p.status !== 0) throw new Error(`apply ${file} FAILED: ${(p.stdout ?? "") + (p.stderr ?? "")}`);
}

function teardown() { for (const c of [...openChildren]) { try { c.kill("SIGKILL"); } catch { /* ignore */ } } sh(["docker", "rm", "-f", CN]); }

// A concurrent worker: runs ONE mutation call that is expected to BLOCK on the barrier, then
// (after release) completes with a success uuid, a 23505 conflict, or a 40P01 deadlock. It is an
// autocommit session, so each SET and the SELECT run as their own implicit transaction and the
// function's pg_advisory_xact_lock is held only for the duration of the SELECT.
function spawnWorker(appName, bodySql) {
  const child = spawn("docker", ["exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"]);
  openChildren.add(child);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  child.stdin.write(`SET application_name='${appName}';\n${bodySql}\n`);
  child.stdin.end();
  const done = new Promise((resolve) => {
    child.on("close", (code) => { openChildren.delete(child); resolve({ code: code ?? -1, out: out.trim(), err: err.trim() }); });
  });
  return { child, done, kill() { try { child.kill("SIGKILL"); } catch { /* ignore */ } } };
}

// A long-lived barrier session that HOLDS the subscription serial lock across steps. Each exec()
// writes a statement and blocks until an `\echo <marker>` confirms completion on stdout.
function openBarrier(appName) {
  const child = spawn("docker", ["exec", "-i", CN, "psql", "-tAX", "-q", "-v", "ON_ERROR_STOP=0", "-U", "postgres", "-d", "datapulse"]);
  openChildren.add(child);
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  return {
    async exec(sql, timeoutMs = 20_000) {
      const marker = `__DONE_${randomUUID().slice(0, 8)}__`;
      const start = out.length;
      child.stdin.write(`${sql}\n\\echo ${marker}\n`);
      const t0 = Date.now();
      while (!out.includes(marker, start)) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`barrier '${appName}' timed out for: ${sql}\nstderr tail: ${err.slice(-300)}`);
        await asleep(60);
      }
      return out.slice(start, out.indexOf(marker, start)).trim();
    },
    async close(timeoutMs = 6000) {
      let exited = false;
      const done = new Promise((r) => child.once("exit", () => { exited = true; openChildren.delete(child); r(); }));
      try { child.stdin.write("\\q\n"); child.stdin.end(); } catch { /* ignore */ }
      const deadline = Date.now() + timeoutMs;
      while (!exited && Date.now() < deadline) await asleep(50);
      if (!exited) { try { child.kill("SIGKILL"); } catch { /* ignore */ } openChildren.delete(child); }
      await Promise.race([done, asleep(0)]);
    },
  };
}

async function waitFor(description, probe, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== null && value !== undefined && value !== false) return value;
    last = value;
    await asleep(150);
  }
  throw new Error(`timed out waiting for: ${description} (last=${last})`);
}

async function withTimeout(promise, ms, description) {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${description}`)), ms); });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(timer); }
}

// Backends currently blocked BY THE BARRIER pid, classified by application_name and returned as a
// deterministic sorted tag string ('B' = build waiting, 'BP' = build + set-projection waiting).
function waitersBlockedBy(barrierPid, buildApp, projApp) {
  return psql(`SELECT coalesce(string_agg(t,'' ORDER BY t),'') FROM (
      SELECT CASE application_name WHEN '${buildApp}' THEN 'B' WHEN '${projApp}' THEN 'P' ELSE 'X' END AS t
        FROM pg_stat_activity
       WHERE ${barrierPid} = ANY(pg_blocking_pids(pid))
         AND application_name IN ('${buildApp}','${projApp}')) s;`);
}

function classify(outcome) {
  const text = `${outcome.out}\n${outcome.err}`;
  if (/deadlock detected/i.test(text)) return "deadlock";                                   // 40P01
  if (/idempotency key reused with different request/i.test(text) || /duplicate key/i.test(text)) return "conflict"; // 23505
  if (outcome.code === 0 && /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(outcome.out)) return "success";
  return `other(code=${outcome.code}: ${text.replace(/\s+/g, " ").slice(0, 140)})`;
}

// Seed one delivery subscription (its own consumer + a validated latest projection). build reads
// the latest projection and requires validated_model_version IS NOT NULL (V0026 safety gate).
function seedSubscription(tag) {
  const consumerId = randomUUID();
  const sub = randomUUID();
  const projection = randomUUID();
  const consumerSub = `abba-consumer-${tag}`;
  psql(`
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumerId}','${TENANT}','iss-${tag}','${consumerSub}','C-${tag}',true,now(),'abba-seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumerId}','supplier',true,900,now(),'abba-seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${projection}','${TENANT}','${sub}',1,1,'["/legalName"]'::jsonb,1,now(),'abba-seed');`);
  return { consumerId, sub, consumerSub };
}

// The FROZEN choreography. IDENTICAL for red and green: the only inputs are the seeded
// subscription and the applied migration set. Returns both worker outcomes + the confirmed
// wait-states, so the caller can assert that steps 1-4 were observed identically on both paths.
async function choreograph(label, seeded) {
  const { consumerId, sub, consumerSub } = seeded;
  const subLock = psql(`SELECT hashtextextended(concat_ws('|','${TENANT}','delivery-snapshot','${sub}'),0);`);
  const barrierApp = `abba-barrier-${label}`;
  const buildApp = `abba-build-${label}`;
  const projApp = `abba-proj-${label}`;
  const idemKey = randomUUID();
  const barrier = openBarrier(barrierApp);
  const workers = [];
  const waitStates = {};
  try {
    // STEP 1 — hold the subscription serial lock (the exact lock both commands take).
    await barrier.exec(`SET application_name='${barrierApp}'; BEGIN; SELECT pg_advisory_xact_lock(${subLock});`);
    const barrierPid = psql(`SELECT pid FROM pg_stat_activity WHERE application_name='${barrierApp}' LIMIT 1;`);
    if (!/^\d+$/.test(barrierPid)) throw new Error(`${label}: barrier backend pid not found (${barrierPid})`);

    // STEP 2 — fire build (new key); it takes the serial lock FIRST and blocks. Confirm it is
    // blocked by the barrier and is the SOLE waiter (first in the lock queue).
    const buildSql = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${consumerSub}';`
      + ` SELECT mdm_api.build_delivery_snapshot('${TENANT}','${consumerSub}','${randomUUID()}','${randomUUID()}','${idemKey}','${consumerId}','${sub}');`;
    const build = spawnWorker(buildApp, buildSql);
    workers.push(build);
    waitStates.step2 = await waitFor(`${label} step2: build is the sole waiter on the barrier`,
      () => (waitersBlockedBy(barrierPid, buildApp, projApp) === "B" ? "B" : null));

    // STEP 3 — fire set-projection with the SAME key; confirm it is ALSO blocked by the barrier
    // (second in the queue). On V0026 it now holds the idem lock; on V0027 it does not.
    const projSql = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='abba-admin-${label}';`
      + ` SELECT mdm_api.set_projection('${TENANT}','abba-admin-${label}','${randomUUID()}','${randomUUID()}','${idemKey}','${sub}','["/legalName"]'::jsonb, NULL);`;
    const proj = spawnWorker(projApp, projSql);
    workers.push(proj);
    waitStates.step3 = await waitFor(`${label} step3: build AND set-projection both blocked by the barrier`,
      () => (waitersBlockedBy(barrierPid, buildApp, projApp) === "BP" ? "BP" : null));

    // STEP 4 — only after BOTH wait-states are confirmed, release the barrier.
    await barrier.exec(`COMMIT;`);

    // STEP 5 — collect both outcomes (bounded).
    const buildOut = await withTimeout(build.done, 30_000, `${label}: build worker did not settle`);
    const projOut = await withTimeout(proj.done, 30_000, `${label}: set-projection worker did not settle`);
    return { label, buildOut, projOut, waitStates };
  } finally {
    try { await barrier.exec(`ROLLBACK;`, 4000); } catch { /* already committed */ }
    for (const w of workers) { try { await withTimeout(w.done, 4000, "worker cleanup"); } catch { w.kill(); } }
    await barrier.close();
  }
}

// Bounded-timeout watchdog: if the whole oracle wedges, force-kill every psql child (releasing
// their locks server-side), tear the container down, and abort non-zero.
const WATCHDOG_MS = Number(process.env.ABBA_ORACLE_BUDGET_MS ?? 5 * 60 * 1000);
const watchdog = setTimeout(() => {
  process.stderr.write(`\nBOUNDED TIMEOUT: oracle exceeded ${WATCHDOG_MS}ms — killing ${openChildren.size} psql child(ren) and tearing down\n`);
  teardown();
  process.exit(2);
}, WATCHDOG_MS);
watchdog.unref();

try {
  teardown();
  if (sh(["docker", "run", "-d", "--name", CN, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  process.stdout.write("[db] starting...\n");
  sleep(4000);
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", CN, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { good += 1; if (good >= 3) break; } else good = 0;
    sleep(1000);
  }
  if (good < 3) throw new Error("db not ready");
  process.stdout.write("[db] ready\n");

  // Apply V0001..V0026 — the OLD lock order is live for the red path.
  const all = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
  for (const f of all.filter((f) => /^V00(0\d|1\d|2[0-6])__/.test(f))) apply(f);
  process.stdout.write("[apply] V0001..V0026\n");

  // A published supplier model (validate_field_allowlist reads entityType + attribute names) and
  // one published master (so the winning build materialises a real, non-empty snapshot).
  const modelDef = JSON.stringify({
    apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
    attributes: [{ name: "legalName" }, { name: "taxId" }],
    lifecycle: { transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "p" }] },
    approvalPolicies: { p: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  }).replace(/'/g, "''");
  psql(`INSERT INTO mdm_control.model_version(id,tenant_id,model_id,version,definition,checksum,status,created_at,created_by)
         VALUES (gen_random_uuid(),'${TENANT}','supplier',1,'${modelDef}'::jsonb, repeat('a',64),'published',now(),'abba-seed');`);
  const master = randomUUID();
  const golden = randomUUID();
  psql(`
    SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='abba-seed';
    INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
      VALUES ('${master}','${TENANT}','supplier',now());
    INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at,published_at,lifecycle_state)
      VALUES ('${golden}','${TENANT}','${master}',1,1,'{"legalName":"ABBA Co","taxId":"7700000001"}'::jsonb,0.9,'published',now(),now(),'published');`);
  const redSeed = seedSubscription("red");
  const greenSeed = seedSubscription("green");
  process.stdout.write("[seed] published supplier model + one published master + red/green subscriptions\n\n");

  // ---- RED: the SAME choreography on V0026 must reproduce the ABBA deadlock. ----
  const red = await choreograph("red-v0026", redSeed);
  const rb = classify(red.buildOut), rp = classify(red.projOut);
  const redDeadlocks = [rb, rp].filter((x) => x === "deadlock").length;
  const redSuccess = [rb, rp].filter((x) => x === "success").length;
  const redConflict = [rb, rp].filter((x) => x === "conflict").length;
  const redDeadlockLine = [red.buildOut, red.projOut]
    .flatMap((o) => `${o.out}\n${o.err}`.split("\n")).find((l) => /deadlock detected/i.test(l)) ?? "(no deadlock line)";
  ok("choreography confirmed both wait-states on V0026 (build sole waiter, then build+proj)",
    red.waitStates.step2 === "B" && red.waitStates.step3 === "BP",
    `step2=${red.waitStates.step2} step3=${red.waitStates.step3}`);
  ok("V0026 RED counterexample: exactly one 40P01 deadlock + one success, no contract 23505",
    redDeadlocks === 1 && redSuccess === 1 && redConflict === 0,
    `build=${rb} proj=${rp} :: ${redDeadlockLine.trim()}`);

  // Apply V0027 — swaps set_projection to the serial-lock-FIRST order (the fix under test).
  apply(all.find((f) => /^V0027__/.test(f)));
  process.stdout.write("\n[apply] V0027\n\n");

  // ---- GREEN: the IDENTICAL choreography on V0027 must be deterministic 202/409, no deadlock. ----
  const green = await choreograph("green-v0027", greenSeed);
  const gb = classify(green.buildOut), gp = classify(green.projOut);
  const greenDeadlocks = [gb, gp].filter((x) => x === "deadlock").length;
  const greenSuccess = [gb, gp].filter((x) => x === "success").length;
  const greenConflict = [gb, gp].filter((x) => x === "conflict").length;
  const greenConflictLine = [green.buildOut, green.projOut]
    .flatMap((o) => `${o.out}\n${o.err}`.split("\n")).find((l) => /idempotency key reused with different request/i.test(l)) ?? "(no conflict line)";
  ok("choreography confirmed both wait-states on V0027 (identical to the V0026 path)",
    green.waitStates.step2 === "B" && green.waitStates.step3 === "BP",
    `step2=${green.waitStates.step2} step3=${green.waitStates.step3}`);
  ok("V0027 GREEN: exactly one success + one 23505 conflict, zero 40P01 deadlock",
    greenSuccess === 1 && greenConflict === 1 && greenDeadlocks === 0,
    `build=${gb} proj=${gp} :: ${greenConflictLine.trim()}`);
  ok("V0027 GREEN: build (first in queue) WINS, set-projection (reused key) is the 23505 loser",
    gb === "success" && gp === "conflict",
    `build=${gb} proj=${gp}`);

  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} ABBA distinguishing checks passed\n`);
  process.stdout.write(`SUMMARY: V0026 -> build=${rb}/proj=${rp} (RED); V0027 -> build=${gb}/proj=${gp} (GREEN)\n`);
  if (failed.length) process.exitCode = 1;
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.stack ?? e.message}\n`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  teardown();
}
