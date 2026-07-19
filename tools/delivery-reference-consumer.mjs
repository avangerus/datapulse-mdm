// P3-I3-S2 — REFERENCE CONSUMER for Consumer Delivery V1.
//
// A one-shot executable that a real external business system would run: it authenticates with
// its OWN OAuth service identity (client_credentials), fetches an immutable snapshot manifest,
// downloads the exact NDJSON part bytes over real HTTP, validates them BYTE-LEVEL before ever
// parsing JSON, then STRUCTURALLY, and only after every check passes atomically replaces its own
// local PostgreSQL replica (staging -> validate -> atomic replace) in a SEPARATE database that
// DataPulse never writes to and whose credentials DataPulse never sees. It acknowledges the
// installed snapshot back to DataPulse ONLY after its own local commit succeeds. On ANY failure —
// corrupt bytes, a local SQL error, or a crash — the OLD local copy stays fully intact and NO
// acknowledgement is sent (except the one deliberate "report a FAILED install" path below).
//
// This is NOT a daemon/scheduler (out of scope for V1): each invocation does exactly one pull.
// It is NOT wired into the product build; nothing else in the repo imports it.
//
// The consumer's own database is addressed via `docker exec <container> psql` (this reference
// implementation's chosen transport in this environment — see tools/delivery-abba-oracle.mjs for
// the same throwaway-container idiom), never via a network driver dependency, and DataPulse's own
// HTTP surface is reached over real fetch()/Keycloak, mirroring tools/delivery-s1-acceptance.mjs.
//
// Usage:
//   node tools/delivery-reference-consumer.mjs --subscription <uuid> [--snapshot <uuid> | --build] [--no-ack]
//
// Required env:
//   DELIVERY_CLIENT_ID, DELIVERY_CLIENT_SECRET        — client_credentials consumer identity
//   DELIVERY_CONSUMER_DB_CONTAINER                    — docker container name of the consumer's OWN postgres
// Optional env (sane local-staging defaults):
//   DELIVERY_API_BASE      (default http://localhost:8080/api/v1)
//   DELIVERY_TOKEN_URL     (default http://localhost:8081/realms/datapulse/protocol/openid-connect/token)
//   DELIVERY_CONSUMER_DB_NAME (default "consumer_replica")
//   DELIVERY_CONSUMER_DB_USER (default "postgres")
//   DELIVERY_FAULT — injects ONE simulated fault AFTER a genuine download from the real server, to
//     prove the fail-closed verification/install logic below actually rejects it:
//       tamper-byte | truncate-part | reorder-parts | drop-part | duplicate-part |
//       wrong-item-count | hash-mismatch      (byte/structural artifact faults — reject before any
//                                              local write; NO acknowledgement is ever sent)
//       bad-content-sha-header                (corrupt ONLY part 0's X-Content-SHA256 transport
//                                              header; bytes+manifest sha+stream sha stay correct, so
//                                              it reaches EXACTLY the header-vs-manifest check)
//       bad-manifest-byte-count               (corrupt ONLY the whole-snapshot manifest.byteCount;
//                                              reaches EXACTLY the reassembled-total byteCount check)
//       bad-part-item-count                   (total-preserving shift of one item's count between
//                                              parts; global itemCount intact, so it reaches EXACTLY
//                                              the per-part itemCount check, not the structural one)
//       manifest-snapshot-id                  (rewrite the resolved manifest's snapshotId so it no
//                                              longer matches --snapshot; reaches EXACTLY the
//                                              snapshotId binding branch, distinct from subscriptionId)
//       sql-fail-mid-install                  (a genuine local SQL error partway through the atomic
//                                              replace; the transaction rolls back and, unless
//                                              --no-ack, a FAILED acknowledgement is sent)
//       kill-before-commit                    (the process is SIGKILLed after writing into the open
//                                              local transaction but strictly before COMMIT, so
//                                              Postgres itself rolls back on disconnect)
//   DELIVERY_FAULT_ALT_SNAPSHOT, DELIVERY_DISABLE_CHECKS — TEST-ONLY, env-gated (default off). The
//     first feeds the manifest-snapshot-id fault a real alternate snapshot id; the second disables an
//     individual verification/safety check (content-sha-header | manifest-byte-count | part-item-count |
//     snapshot-id-binding | start-window) so a mutation battery can prove each is load-bearing. With both
//     unset the install/verify flow is the production path, byte-for-byte.
//
// stdout carries EXACTLY one line: a JSON result object, so a caller can parse it reliably even
// when stderr carries human-readable progress. Exit code is 0 for "ran to completion" (regardless
// of whether the outcome was INSTALLED / REJECTED / INSTALL_FAILED — that distinction is carried
// in the JSON result, not the exit code) and non-zero ONLY for a genuine unexpected internal error.
import { randomUUID, createHash } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const API_BASE = process.env.DELIVERY_API_BASE || "http://localhost:8080/api/v1";
const TOKEN_URL = process.env.DELIVERY_TOKEN_URL || "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const DB_CONTAINER = process.env.DELIVERY_CONSUMER_DB_CONTAINER;
const DB_NAME = process.env.DELIVERY_CONSUMER_DB_NAME || "consumer_replica";
const DB_USER = process.env.DELIVERY_CONSUMER_DB_USER || "postgres";
const CLIENT_ID = process.env.DELIVERY_CLIENT_ID;
const CLIENT_SECRET = process.env.DELIVERY_CLIENT_SECRET;
const FAULT = process.env.DELIVERY_FAULT || "";
// TEST-ONLY, env-gated. A snapshot id substituted into the RESOLVED manifest by the
// `manifest-snapshot-id` fault, so its `snapshotId != --snapshot` binding branch fires in isolation
// (subscriptionId is left correct). When a real alternate snapshot of the SAME subscription is
// supplied, disabling the binding check makes the un-requested snapshot download+install cleanly —
// the mutation battery's RED path. Empty by default.
const FAULT_ALT_SNAPSHOT = process.env.DELIVERY_FAULT_ALT_SNAPSHOT || "";
// TEST-ONLY, env-gated set of individual verification checks to DISABLE, so a mutation battery can
// prove each is load-bearing (a disabled check must let its matching fault through and INSTALL).
// Empty by default: with neither DELIVERY_FAULT nor DELIVERY_DISABLE_CHECKS set, the install/verify
// flow below is the production path unchanged. Ids: content-sha-header | manifest-byte-count |
// part-item-count | snapshot-id-binding | start-window.
const DISABLED_CHECKS = new Set((process.env.DELIVERY_DISABLE_CHECKS || "").split(",").map((s) => s.trim()).filter(Boolean));
const checkOn = (id) => !DISABLED_CHECKS.has(id);

// TEST/OBSERVABILITY-ONLY, env-gated (default OFF). Purely additive wall-clock instrumentation for the
// P3-I3-S3b capacity certification: when DELIVERY_TIMING=1, the emitted JSON result carries a `timings`
// object with per-phase millisecond deltas (manifest fetch, part download, byte-level verify, structural
// verify, atomic install, acknowledge). It changes NOTHING about the verify/install/ack logic or its
// order — it only reads the wall clock between the already-existing phase boundaries in main(). With the
// var unset the production path is byte-for-byte unchanged (like every other DELIVERY_* env gate here).
const TIMING = process.env.DELIVERY_TIMING === "1";
const _timings = {};
// Monotonic laps (performance.now(); Date.now() can step under clock adjustment mid-measurement).
const _mono = () => Math.round(performance.now());
let _tLast = 0;
const _lap = (key) => { if (TIMING) { const now = _mono(); _timings[key] = now - _tLast; _tLast = now; } };

// TEST-ONLY, env-gated (default off). Deterministically forces the retention deadline the
// start-window guard evaluates, so a probe can prove the exact boundary (899/900/901s) and the
// missing/invalid fail-closed cases without depending on sub-second wall-clock timing:
//   a number N  -> retainedAtLeastUntil := now + N seconds (evaluated AT the guard)
//   "missing"   -> retainedAtLeastUntil removed from the manifest
//   "invalid"   -> retainedAtLeastUntil := an unparseable string
// Unset by default: the real published deadline is used verbatim.
const FAULT_RETENTION = process.env.DELIVERY_FAULT_RETENTION;
// TEST-ONLY, env-gated (default off). Simulate the acknowledgement HTTP outcome AFTER a successful
// local commit, to prove the consumer does NOT mask a non-202/failed ack as a normal INSTALLED and
// that the DURABLE-KEY recovery converges instead of duplicating:
//   "transport"         -> the ack call throws BEFORE the server is contacted (server records nothing)
//   "422" / "500"       -> the ack short-circuits to that status WITHOUT contacting the server
//   "lost-after-commit" -> the ack REALLY reaches the server (it records exactly one ack), then the
//                          client treats the response as lost (throws). A durable-key retry from a NEW
//                          process must converge on that SAME server ack (no duplicate).
// Unset by default: the real acknowledgement is sent.
const FAULT_ACK = process.env.DELIVERY_FAULT_ACK || "";
function applyRetentionFault(manifest) {
  if (FAULT_RETENTION === undefined) return manifest;
  if (FAULT_RETENTION === "missing") { const { retainedAtLeastUntil, ...rest } = manifest; return rest; }
  if (FAULT_RETENTION === "invalid") return { ...manifest, retainedAtLeastUntil: "not-a-timestamp" };
  const n = Number(FAULT_RETENTION);
  if (Number.isFinite(n)) return { ...manifest, retainedAtLeastUntil: new Date(Date.now() + n * 1000).toISOString() };
  return manifest;
}

// Start-window guard (P3-I3-S3a). A snapshot is retained at least until its published
// manifest.retainedAtLeastUntil; a single min-age floor cannot protect a download STARTED a
// second before that deadline. So BEFORE downloading, the consumer requires STRICTLY MORE than
// START_WINDOW_SECONDS of guaranteed window to remain; short of that (or when the deadline is
// absent/unparseable) it starts NOTHING (no download, no replica/meta change, no ack) and
// re-resolves (or builds) current instead. The value tracks the approved envelope (a full
// install completes well within 15 minutes). The "start-window" id is one more env-gated
// DELIVERY_DISABLE_CHECKS switch (default ON), so a mutation battery can prove the guard is
// load-bearing (disable it -> a short-window snapshot is downloaded and installed).
//
// The env override DELIVERY_START_WINDOW_SECONDS may only RAISE the threshold: the hard floor
// of 900s is never lowered by it (a smaller, non-numeric or missing value is pinned to 900), so
// no environment can weaken the guarantee the guard enforces.
const START_WINDOW_FLOOR_SECONDS = 900;
function effectiveStartWindow(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > START_WINDOW_FLOOR_SECONDS ? n : START_WINDOW_FLOOR_SECONDS;
}
const START_WINDOW_SECONDS = effectiveStartWindow(process.env.DELIVERY_START_WINDOW_SECONDS);

// The guard proceeds with a snapshot ONLY when a valid deadline leaves STRICTLY MORE than the
// threshold: a missing/unparseable deadline (remaining === null) or remaining <= threshold both
// fail the guard. This makes 900s (==threshold) and 899s NOT start, while 901s starts.
function startWindowSatisfied(remaining, threshold = START_WINDOW_SECONDS) {
  return remaining !== null && remaining > threshold;
}

const KNOWN_FAULTS = new Set([
  "", "tamper-byte", "truncate-part", "reorder-parts", "drop-part", "duplicate-part",
  "wrong-item-count", "hash-mismatch", "sql-fail-mid-install", "kill-before-commit",
  // Four isolated single-quantity faults (below): each corrupts ONLY its target quantity so it
  // reaches EXACTLY one verification check and is not short-circuited by an adjacent one.
  "bad-content-sha-header", "bad-manifest-byte-count", "bad-part-item-count", "manifest-snapshot-id",
]);

function log(message) {
  process.stderr.write(`[reference-consumer] ${message}\n`);
}

function usageError(message) {
  process.stderr.write(`${message}\nUsage: node tools/delivery-reference-consumer.mjs --subscription <uuid> [--snapshot <uuid> | --build] [--no-ack]\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { subscription: null, snapshot: null, build: false, noAck: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--subscription") args.subscription = argv[++i];
    else if (a === "--snapshot") args.snapshot = argv[++i];
    else if (a === "--build") args.build = true;
    else if (a === "--no-ack") args.noAck = true;
    else usageError(`unknown argument: ${a}`);
  }
  if (!args.subscription) usageError("--subscription is required");
  if (args.snapshot && args.build) usageError("--snapshot and --build are mutually exclusive");
  return args;
}

const asleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");
const countNewlines = (buffer) => { let n = 0; for (const b of buffer) if (b === 0x0a) n += 1; return n; };

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

// ------------------------------------------------------------------ DataPulse HTTP (real)

async function getToken() {
  if (!CLIENT_ID || !CLIENT_SECRET) usageError("DELIVERY_CLIENT_ID and DELIVERY_CLIENT_SECRET are required env vars");
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", CLIENT_ID);
  body.set("client_secret", CLIENT_SECRET);
  const response = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`client_credentials token request -> ${response.status}: ${text}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error(`no access_token in token response: ${text}`);
  return json.access_token;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

async function api(method, path, token, body, extraHeaders = {}) {
  const headers = { "X-Correlation-Id": randomUUID(), ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") {
    if (!headers["Idempotency-Key"]) headers["Idempotency-Key"] = randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${API_BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : safeJson(text) };
}

async function downloadPart(snapshotId, partNumber, token) {
  const response = await fetch(`${API_BASE}/delivery/snapshots/${snapshotId}/parts/${partNumber}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Correlation-Id": randomUUID() },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.status !== 200) throw new Error(`GET part ${partNumber} -> ${response.status}: ${bytes.toString("utf8")}`);
  return { partNumber, bytes, sha256Header: response.headers.get("x-content-sha256") };
}

async function pollManifestReady(snapshotId, token, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus;
  while (Date.now() < deadline) {
    const res = await api("GET", `/delivery/snapshots/${snapshotId}`, token);
    lastStatus = res.status;
    if (res.status === 200 && res.body?.state === "READY") return res.body;
    await asleep(400);
  }
  throw new Error(`timed out waiting for snapshot ${snapshotId} to become READY (last status ${lastStatus})`);
}

async function resolveManifest(args, token) {
  if (args.snapshot) {
    const res = await api("GET", `/delivery/snapshots/${args.snapshot}`, token);
    if (res.status !== 200) throw new Error(`GET manifest ${args.snapshot} -> ${res.status}: ${JSON.stringify(res.body)}`);
    if (res.body.state !== "READY") throw new Error(`snapshot ${args.snapshot} is not READY (state=${res.body.state})`);
    return res.body;
  }
  if (args.build) {
    const build = await api("POST", `/delivery/subscriptions/${args.subscription}/snapshots`, token, {});
    if (build.status !== 202) throw new Error(`POST build -> ${build.status}: ${JSON.stringify(build.body)}`);
    return pollManifestReady(build.body.commandId, token);
  }
  const res = await api("GET", `/delivery/subscriptions/${args.subscription}/snapshots/current`, token);
  if (res.status !== 200) throw new Error(`GET current -> ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

// Fail-closed: the manifest the server returned MUST be the exact snapshot/subscription the caller
// asked for. Without this, `--subscription A --snapshot <B's snapshot>` would silently install B's
// data into A's local replica. Checked BEFORE any part download or local write.
function manifestBindingError(args, manifest) {
  if (checkOn("snapshot-id-binding") && args.snapshot && manifest.snapshotId !== args.snapshot) {
    return `manifest snapshotId ${manifest.snapshotId} != requested --snapshot ${args.snapshot}`;
  }
  if (manifest.subscriptionId !== args.subscription) {
    return `manifest subscriptionId ${manifest.subscriptionId} != requested --subscription ${args.subscription}`;
  }
  return null;
}

// Seconds of the published retention guarantee still remaining. Returns null — which the guard
// treats as fail-closed — when the manifest carries NO usable deadline: an absent
// retainedAtLeastUntil or an unparseable one. A retention-aware server always publishes it; a
// consumer must not START an install it cannot bound, so "no valid deadline" is a refusal, not
// a no-op.
function windowRemainingSeconds(manifest) {
  if (!manifest || manifest.retainedAtLeastUntil === undefined || manifest.retainedAtLeastUntil === null
      || manifest.retainedAtLeastUntil === "") return null;
  const until = Date.parse(manifest.retainedAtLeastUntil);
  if (Number.isNaN(until)) return null;
  return (until - Date.now()) / 1000;
}

// Fail-closed start-window guard: proceed with the requested snapshot ONLY when a VALID deadline
// leaves STRICTLY MORE than START_WINDOW_SECONDS. A missing/unparseable deadline, or a remaining
// window <= the threshold, abandons it WITHOUT any download/replica/meta change/ack and
// re-resolves current (then builds a fresh one) — each of which must itself clear the same
// strict threshold. Returns { manifest } to proceed with (possibly switched to current), or
// { insufficient } when nothing offers a sufficient, validly-bounded window.
async function ensureStartWindow(args, manifest, token) {
  if (!checkOn("start-window")) return { manifest };
  const remaining = windowRemainingSeconds(manifest);
  if (startWindowSatisfied(remaining)) return { manifest };
  const why = remaining === null ? "no valid retainedAtLeastUntil deadline" : `only ${Math.round(remaining)}s remains (<= ${START_WINDOW_SECONDS}s)`;
  log(`start-window guard: ${why} for snapshot ${manifest.snapshotId}; NOT starting it (no download, no replica/meta change, no ack). Re-resolving current...`);
  const cur = await api("GET", `/delivery/subscriptions/${args.subscription}/snapshots/current`, token);
  if (cur.status === 200) {
    const curRemaining = windowRemainingSeconds(cur.body);
    if (startWindowSatisfied(curRemaining)) {
      log(`re-resolved current snapshot ${cur.body.snapshotId} (${Math.round(curRemaining)}s window) — installing it instead`);
      return { manifest: cur.body, switched: true };
    }
  }
  const built = await api("POST", `/delivery/subscriptions/${args.subscription}/snapshots`, token, {});
  if (built.status === 202) {
    const fresh = await pollManifestReady(built.body.commandId, token);
    const freshRemaining = windowRemainingSeconds(fresh);
    if (startWindowSatisfied(freshRemaining)) {
      log(`built a fresh current snapshot ${fresh.snapshotId} (${Math.round(freshRemaining)}s window) — installing it instead`);
      return { manifest: fresh, switched: true };
    }
  }
  return { insufficient: true };
}

// The EXACT acknowledgement request body for an outcome — persisted verbatim into the durable pending
// row so a recovery retry re-sends byte-identical body under the SAME Idempotency-Key (the DB ack is
// idempotent on key + body: same key + same body converges; same key + different body 409-conflicts).
function ackBody(outcome, errorCode, errorMessage) {
  const body = { outcome };
  if (errorCode !== undefined && errorCode !== null) body.errorCode = errorCode;
  if (errorMessage !== undefined && errorMessage !== null) body.errorMessage = errorMessage;
  return body;
}

// Send an acknowledgement under a DURABLE, caller-supplied Idempotency-Key (never a fresh random one),
// so a retry after a lost response re-uses the exact same key and the server converges on one ack.
async function acknowledge(snapshotId, token, body, idempotencyKey) {
  const headers = idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {};
  if (FAULT_ACK === "transport") throw new Error("injected ack transport failure before server contact (DELIVERY_FAULT_ACK=transport)");
  if (FAULT_ACK === "422" || FAULT_ACK === "500") return { status: Number(FAULT_ACK), body: { injected: true } };
  if (FAULT_ACK === "lost-after-commit") {
    // The ack REALLY reaches the server (recorded there), but the client then treats the response as
    // lost — proving a durable-key retry converges on that SAME server ack, never a duplicate.
    await api("POST", `/delivery/snapshots/${snapshotId}/ack`, token, body, headers);
    throw new Error("injected: acknowledgement committed on the server but the response was lost (DELIVERY_FAULT_ACK=lost-after-commit)");
  }
  return api("POST", `/delivery/snapshots/${snapshotId}/ack`, token, body, headers);
}

// ------------------------------------------------------------------ fault injection (client-side)

// Every fault is applied to REAL bytes/manifest fields already fetched from the real server —
// this proves the CONSUMER's own verification catches corruption, not that the server ever serves
// bad data (it never does; DataPulse's stored parts/manifests are immutable and correct).
function applyFault(fault, manifest, partsData) {
  switch (fault) {
    case "":
      return { manifest, partsData };
    case "tamper-byte": {
      const mutated = partsData.map((p) => ({ ...p }));
      mutated[0].bytes = Buffer.from(mutated[0].bytes);
      mutated[0].bytes[0] ^= 0x01;
      return { manifest, partsData: mutated };
    }
    case "truncate-part": {
      const mutated = partsData.map((p) => ({ ...p }));
      mutated[0].bytes = mutated[0].bytes.subarray(0, Math.max(0, mutated[0].bytes.length - 1));
      return { manifest, partsData: mutated };
    }
    case "reorder-parts": {
      requireMultiPart(partsData, fault);
      return { manifest, partsData: [...partsData].reverse() };
    }
    case "drop-part": {
      requireMultiPart(partsData, fault);
      return { manifest, partsData: partsData.slice(0, -1) };
    }
    case "duplicate-part": {
      requireMultiPart(partsData, fault);
      return { manifest, partsData: [...partsData, partsData[0]] };
    }
    case "wrong-item-count":
      return { manifest: { ...manifest, itemCount: manifest.itemCount + 1 }, partsData };
    case "hash-mismatch": {
      const last = manifest.streamSha256.slice(-1);
      const flipped = manifest.streamSha256.slice(0, -1) + (last === "0" ? "1" : "0");
      return { manifest: { ...manifest, streamSha256: flipped }, partsData };
    }
    // Isolated: corrupt ONLY part 0's X-Content-SHA256 transport header value. Its bytes, the
    // manifest per-part sha, and the whole-stream sha stay correct, so byte-size and per-part-sha
    // pass and the fault reaches EXACTLY the header-vs-manifest check.
    case "bad-content-sha-header": {
      const mutated = partsData.map((p) => ({ ...p }));
      const good = mutated[0].sha256Header ?? sha256Hex(mutated[0].bytes);
      mutated[0].sha256Header = good.slice(0, -1) + (good.slice(-1) === "0" ? "1" : "0");
      return { manifest, partsData: mutated };
    }
    // Isolated: corrupt ONLY the whole-snapshot manifest.byteCount. Every per-part field and the
    // stream sha stay correct, so the fault reaches EXACTLY the reassembled-total byteCount check
    // (asserted before the stream-sha check).
    case "bad-manifest-byte-count":
      return { manifest: { ...manifest, byteCount: manifest.byteCount + 1 }, partsData };
    // Isolated: a total-preserving shift of one item's count from the LAST part to the FIRST, so the
    // GLOBAL itemCount is unchanged (the structural check stays satisfied) but part 0's declared
    // per-part itemCount no longer equals its real NDJSON line count — reaching EXACTLY the per-part
    // itemCount check at BYTE level.
    case "bad-part-item-count": {
      requireMultiPart(partsData, fault);
      const parts = manifest.parts.map((p) => ({ ...p }));
      const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const lastPart = ordered[ordered.length - 1];
      if (lastPart.itemCount < 1) {
        throw new Error(`${fault} fault needs a last part with itemCount >= 1 to keep the global total; got ${lastPart.itemCount}. Test precondition failure, not a verification result.`);
      }
      ordered[0].itemCount += 1;
      lastPart.itemCount -= 1;
      return { manifest: { ...manifest, parts }, partsData };
    }
    case "manifest-snapshot-id":
      // Applied EARLIER (to the resolved manifest, before the binding check); here the downloaded
      // parts are genuine and pass verification unchanged when the binding check is disabled.
    case "sql-fail-mid-install":
    case "kill-before-commit":
      // Applied later, during the local install step; the downloaded artifact itself is genuine
      // and must pass byte-level/structural verification unchanged.
      return { manifest, partsData };
    default:
      throw new Error(`unknown DELIVERY_FAULT: ${fault}`);
  }
}

function requireMultiPart(partsData, fault) {
  if (partsData.length < 2) {
    throw new Error(`${fault} fault requires a genuinely multi-part snapshot (>= 2 real parts); got ${partsData.length}. This is a test precondition failure, not a verification result.`);
  }
}

// ------------------------------------------------------------------ verification pipeline

// BYTE-LEVEL: per-part identity, order, count, per-part byte size, per-part SHA-256, and the
// ordered-stream SHA-256 — every one of these is checked BEFORE any JSON parsing happens.
function verifyByteLevel(manifest, partsData) {
  if (partsData.length !== manifest.partCount) {
    throw new Error(`part count mismatch: downloaded ${partsData.length}, manifest declares ${manifest.partCount}`);
  }
  const declared = [...manifest.parts].sort((a, b) => a.partNumber - b.partNumber);
  const gotSequence = partsData.map((p) => p.partNumber);
  const wantSequence = declared.map((p) => p.partNumber);
  if (JSON.stringify(gotSequence) !== JSON.stringify(wantSequence)) {
    throw new Error(`part identity/order mismatch: got [${gotSequence}], manifest declares [${wantSequence}]`);
  }
  for (let i = 0; i < partsData.length; i++) {
    const want = declared[i];
    const got = partsData[i];
    if (got.bytes.length !== want.byteCount) {
      throw new Error(`part ${want.partNumber} byte-size mismatch: downloaded ${got.bytes.length} bytes, manifest declares ${want.byteCount}`);
    }
    const gotSha = sha256Hex(got.bytes);
    if (gotSha !== want.sha256) {
      throw new Error(`part ${want.partNumber} SHA-256 mismatch: downloaded bytes hash to ${gotSha}, manifest declares ${want.sha256}`);
    }
    // The server's X-Content-SHA256 transport header must corroborate the manifest's per-part sha,
    // tying the bytes actually delivered on the wire to the immutable manifest (not just to itself).
    if (checkOn("content-sha-header") && got.sha256Header !== want.sha256) {
      throw new Error(`part ${want.partNumber} X-Content-SHA256 header ${got.sha256Header} disagrees with the manifest sha ${want.sha256}`);
    }
    // Per-part item count == NDJSON line count (every framed line, including the part's last, ends
    // with LF), checked at BYTE level against the manifest's declared per-part itemCount.
    const lineCount = countNewlines(got.bytes);
    if (checkOn("part-item-count") && lineCount !== want.itemCount) {
      throw new Error(`part ${want.partNumber} item-count mismatch: ${lineCount} NDJSON line(s) but manifest declares itemCount ${want.itemCount}`);
    }
  }
  const stream = Buffer.concat(partsData.map((p) => p.bytes));
  // Total received bytes must equal the manifest's declared whole-snapshot byteCount.
  if (checkOn("manifest-byte-count") && stream.length !== manifest.byteCount) {
    throw new Error(`total byte-count mismatch: reassembled ${stream.length} bytes, manifest declares byteCount ${manifest.byteCount}`);
  }
  const streamSha = sha256Hex(stream);
  if (streamSha !== manifest.streamSha256) {
    throw new Error(`ordered-stream SHA-256 mismatch: reassembled bytes hash to ${streamSha}, manifest declares ${manifest.streamSha256}`);
  }
  return stream;
}

// STRUCTURAL: only reached once every byte-level check above has passed. UTF-8, one JSON object
// per line, trailing LF, required DeliverySnapshotItem fields, revision consistency, entityId
// uniqueness, and the parsed item count against the manifest's declared itemCount.
function verifyStructural(manifest, stream) {
  const text = stream.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(stream)) throw new Error("stream is not valid UTF-8");
  if (stream.length === 0) {
    if (manifest.itemCount !== 0) throw new Error(`empty stream but manifest declares itemCount=${manifest.itemCount}`);
    return [];
  }
  if (!text.endsWith("\n")) throw new Error("NDJSON stream does not end with a trailing LF");
  const lines = text.slice(0, -1).split("\n");
  if (lines.some((line) => line.length === 0)) throw new Error("NDJSON stream contains a blank line");
  const required = ["entityId", "goldenVersion", "schemaVersion", "publishedAt", "projectionRevision", "contractRevision", "data"];
  const items = lines.map((line, index) => {
    let obj;
    try { obj = JSON.parse(line); } catch (error) { throw new Error(`line ${index + 1} is not valid JSON: ${error.message}`); }
    for (const field of required) {
      if (!(field in obj)) throw new Error(`line ${index + 1} is missing required field '${field}'`);
    }
    if (typeof obj.data !== "object" || obj.data === null || Array.isArray(obj.data)) {
      throw new Error(`line ${index + 1} field 'data' is not a JSON object`);
    }
    if (obj.projectionRevision !== manifest.projectionRevision || obj.contractRevision !== manifest.contractRevision) {
      throw new Error(`line ${index + 1} projection/contract revision ${obj.projectionRevision}/${obj.contractRevision} disagrees with the manifest ${manifest.projectionRevision}/${manifest.contractRevision}`);
    }
    return obj;
  });
  const ids = new Set(items.map((item) => item.entityId));
  if (ids.size !== items.length) throw new Error("duplicate entityId within the snapshot");
  if (items.length !== manifest.itemCount) {
    throw new Error(`parsed item count ${items.length} disagrees with manifest itemCount ${manifest.itemCount}`);
  }
  return items;
}

// ------------------------------------------------------------------ consumer's own local DB

function oneShotPsql(sql, { allowFail = false } = {}) {
  if (!DB_CONTAINER) usageError("DELIVERY_CONSUMER_DB_CONTAINER is a required env var");
  const result = spawnSync("docker", ["exec", "-i", DB_CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", DB_USER, "-d", DB_NAME], { input: sql, encoding: "utf8" });
  const out = ((result.stdout ?? "") + (result.stderr ?? "")).trim();
  if (!allowFail && result.status !== 0) throw new Error(`consumer-db psql failed: ${out}`);
  return { status: result.status, out };
}

// A long-lived psql session for the ONE fault (kill-before-commit) that needs to hold an open
// transaction across a deliberate mid-flight process kill. Mirrors tools/delivery-s1-acceptance.mjs's
// openPsqlSession marker-based completion protocol.
function openDbSession() {
  if (!DB_CONTAINER) usageError("DELIVERY_CONSUMER_DB_CONTAINER is a required env var");
  const child = spawn("docker", ["exec", "-i", DB_CONTAINER, "psql", "-tAX", "-q", "-v", "ON_ERROR_STOP=1", "-U", DB_USER, "-d", DB_NAME]);
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", () => { /* ignored: hard-kill path never reads stderr back */ });
  return {
    async exec(sql, timeoutMs = 15_000) {
      const marker = `__DONE_${randomUUID().slice(0, 8)}__`;
      const start = out.length;
      child.stdin.write(`${sql}\n\\echo ${marker}\n`);
      const t0 = Date.now();
      while (!out.includes(marker, start)) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`consumer-db session timed out running: ${sql}`);
        await asleep(50);
      }
      return out.slice(start, out.indexOf(marker, start)).trim();
    },
    hardKill() { try { child.kill("SIGKILL"); } catch { /* ignore */ } },
  };
}

function ensureReplicaSchema() {
  oneShotPsql(`
    CREATE TABLE IF NOT EXISTS delivery_replica (
      entity_id uuid PRIMARY KEY,
      golden_version bigint NOT NULL,
      schema_version bigint NOT NULL,
      published_at timestamptz NOT NULL,
      projection_revision integer NOT NULL,
      contract_revision integer NOT NULL,
      data jsonb NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delivery_replica_staging (
      entity_id uuid PRIMARY KEY,
      golden_version bigint NOT NULL,
      schema_version bigint NOT NULL,
      published_at timestamptz NOT NULL,
      projection_revision integer NOT NULL,
      contract_revision integer NOT NULL,
      data jsonb NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delivery_replica_meta (
      singleton boolean PRIMARY KEY DEFAULT true,
      subscription_id uuid,
      snapshot_id uuid,
      generation bigint,
      entity_type text,
      installed_at timestamptz
    );
    INSERT INTO delivery_replica_meta(singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;
    -- Durable acknowledgement-recovery identity (at most ONE unresolved pending ack). The
    -- Idempotency-Key and the EXACT ack body are written ATOMICALLY inside the install transaction,
    -- so a crash / lost response after the local replace leaves a durable record a NEW process can
    -- replay under the SAME key. Cleared only after a confirmed HTTP 202.
    CREATE TABLE IF NOT EXISTS delivery_replica_pending_ack (
      singleton boolean PRIMARY KEY DEFAULT true,
      idempotency_key uuid NOT NULL,
      snapshot_id uuid NOT NULL,
      subscription_id uuid NOT NULL,
      body jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

// The pending-ack INSERT folded into the install transaction so the durable recovery identity commits
// ATOMICALLY with the new local replica (never separately, never after). It is INSERT-ONLY / fail-closed:
// NO ON CONFLICT clause. The install transaction has already refused (under the meta lock, see
// pendingGuardStatement) to proceed when ANY pending row exists, so at this point the singleton pending
// row is guaranteed absent; a plain INSERT therefore always succeeds on the honest path, and — as
// defense in depth — if a pending row somehow appeared concurrently, the singleton PRIMARY KEY conflict
// (23505) ABORTS the whole transaction fail-closed rather than SILENTLY OVERWRITING another install's
// pending ack (the C3 Blocker-A defect: ON CONFLICT DO UPDATE let a late install clobber the winner's
// durable recovery key, losing it forever if that winner's ack response was lost).
function pendingAckInsertStatement({ idempotencyKey, snapshotId, subscriptionId, body }) {
  return `INSERT INTO delivery_replica_pending_ack(singleton, idempotency_key, snapshot_id, subscription_id, body, created_at)
    VALUES (true, ${sqlLiteral(idempotencyKey)}::uuid, ${sqlLiteral(snapshotId)}::uuid, ${sqlLiteral(subscriptionId)}::uuid, ${sqlLiteral(JSON.stringify(body))}::jsonb, now());`;
}

// The pending-existence decision that MUST be made INSIDE the install transaction, AFTER the meta
// singleton lock is held (guardStatement takes it FOR UPDATE) and BEFORE any replica/meta change, so it
// serialises against every concurrent install on the SAME lock the guard already holds. If ANY pending
// ack exists, this install is refused fail-closed (SQLSTATE 55000 with a 'pending-guard:' marker the
// caller maps to a REJECTED with NO replace and NO acknowledgement): a competitor that sees a pending
// ack never changes replica/meta and never overwrites it; it fails loud and the durable pending is left
// intact for its owner's same-key recovery (resolved by the recovery-first path on the next invocation).
// The top-level readPendingAck() gate handles the common case; this guard closes the race where a
// competitor committed its pending between our pre-transaction read and our acquisition of the meta lock.
function pendingGuardStatement() {
  return `DO $pending$
BEGIN
  IF EXISTS (SELECT 1 FROM delivery_replica_pending_ack WHERE singleton) THEN
    RAISE EXCEPTION 'pending-guard: an unresolved pending acknowledgement exists; refusing to install over it' USING ERRCODE = '55000';
  END IF;
END $pending$;`;
}

function readPendingAck() {
  ensureReplicaSchema();
  const out = oneShotPsql("SELECT coalesce((SELECT json_build_object('key', idempotency_key, 'snapshotId', snapshot_id, 'subscriptionId', subscription_id, 'body', body)::text FROM delivery_replica_pending_ack WHERE singleton), '');").out.trim();
  if (!out) return null;
  try { return JSON.parse(out); } catch { return null; }
}

// COMPARE-AND-DELETE: clear ONLY the exact pending row we just acknowledged, matched on idempotency key,
// snapshot, subscription AND body. A bare `DELETE WHERE singleton` (the C3 Blocker-A defect) let one
// process delete a DIFFERENT install's pending ack; requiring the full identity to match means a process
// can only ever retire the pending ack it actually confirmed on the server. Exposed as a statement
// builder so the ACK-recovery barrier drives the SAME compare-and-delete a mutation would weaken.
function clearPendingAckStatement({ key, snapshotId, subscriptionId, body }) {
  return `DELETE FROM delivery_replica_pending_ack WHERE singleton
    AND idempotency_key = ${sqlLiteral(key)}::uuid
    AND snapshot_id = ${sqlLiteral(snapshotId)}::uuid
    AND subscription_id = ${sqlLiteral(subscriptionId)}::uuid
    AND body = ${sqlLiteral(JSON.stringify(body))}::jsonb;`;
}
function clearPendingAck(identity) {
  oneShotPsql(clearPendingAckStatement(identity));
}

function replicaRowValues(item) {
  return `(${sqlLiteral(item.entityId)}::uuid, ${item.goldenVersion}, ${item.schemaVersion}, ${sqlLiteral(item.publishedAt)}::timestamptz, ${item.projectionRevision}, ${item.contractRevision}, ${sqlLiteral(JSON.stringify(item.data))}::jsonb)`;
}

// Consumer-owned replica monotonicity + identity guard, run FIRST inside the SAME install
// transaction. It locks the singleton meta row (FOR UPDATE) and, once a prior generation exists,
// fails CLOSED on: a different subscription/entity identity (a snapshot of a DIFFERENT subscription
// must never silently overwrite this replica), or an incoming generation strictly LOWER than the
// installed one (a stale/older snapshot must never regress the replica). Same-or-newer generation
// of the SAME identity is allowed (a same-generation reinstall is an idempotent no-op replace). The
// FOR UPDATE lock serializes concurrent installs on the meta row, so in ANY completion order the
// older install either blocks then refuses, or is cleanly superseded — the old generation can never
// remain active. Refusals raise SQLSTATE 55000 with a 'replica-guard:' marker the caller maps to a
// fail-closed REJECTED (no replace, no acknowledgement).
function guardStatement(manifest) {
  const sub = `${sqlLiteral(manifest.subscriptionId)}::uuid`;
  const entity = sqlLiteral(manifest.entityType);
  const gen = Number(manifest.generation);
  return `DO $guard$
DECLARE cur RECORD;
BEGIN
  SELECT subscription_id, snapshot_id, generation, entity_type INTO cur FROM delivery_replica_meta WHERE singleton FOR UPDATE;
  IF cur.generation IS NOT NULL THEN
    IF cur.subscription_id IS DISTINCT FROM ${sub} THEN
      RAISE EXCEPTION 'replica-guard: subscription identity change refused (installed % vs incoming %)', cur.subscription_id, ${sub} USING ERRCODE = '55000';
    END IF;
    IF cur.entity_type IS DISTINCT FROM ${entity} THEN
      RAISE EXCEPTION 'replica-guard: entity-type identity change refused (installed % vs incoming %)', cur.entity_type, ${entity} USING ERRCODE = '55000';
    END IF;
    IF ${gen} < cur.generation THEN
      RAISE EXCEPTION 'replica-guard: generation monotonicity refused (incoming % < installed %)', ${gen}, cur.generation USING ERRCODE = '55000';
    END IF;
  END IF;
END $guard$;`;
}

// staging -> validate (already done by verify*) -> atomic replace. The whole replace is ONE
// transaction: readers of delivery_replica never see a partial state, and a master absent from
// the new full item set is simply never re-inserted (the DELETE+INSERT-from-staging IS the
// "disappeared from the new full snapshot" semantics — no separate tombstone/patch logic needed).
function stagingAndReplaceStatements(manifest, items) {
  const insertStaging = items.length === 0
    ? "-- empty snapshot: nothing to stage"
    : `INSERT INTO delivery_replica_staging(entity_id, golden_version, schema_version, published_at, projection_revision, contract_revision, data) VALUES\n${items.map(replicaRowValues).join(",\n")};`;
  return [
    "TRUNCATE delivery_replica_staging;",
    insertStaging,
    "DELETE FROM delivery_replica;",
    "INSERT INTO delivery_replica SELECT * FROM delivery_replica_staging;",
    `UPDATE delivery_replica_meta SET subscription_id=${sqlLiteral(manifest.subscriptionId)}::uuid, snapshot_id=${sqlLiteral(manifest.snapshotId)}::uuid, generation=${manifest.generation}, entity_type=${sqlLiteral(manifest.entityType)}, installed_at=now() WHERE singleton;`,
    "TRUNCATE delivery_replica_staging;",
  ];
}

// A fail-closed refusal is either the monotonicity/identity replica guard OR the pending-ack guard;
// both raise 55000 with their own marker and both mean "aborted with NO replace, send NO ack".
function guardRefusal(out) {
  return /replica-guard:|pending-guard:/.test(out) ? (out.split("\n").find((l) => /replica-guard:|pending-guard:/.test(l)) ?? out).trim() : null;
}

async function installAtomically(manifest, items, fault, pendingStatement) {
  ensureReplicaSchema();
  const guard = guardStatement(manifest);
  // The pending-existence decision runs INSIDE the transaction, immediately after the guard's meta
  // FOR UPDATE lock, so it serialises against concurrent installs on that same lock and refuses (does
  // NOT overwrite) when any pending ack already exists. See pendingGuardStatement.
  const pendingGuard = pendingGuardStatement();
  const statements = stagingAndReplaceStatements(manifest, items);

  if (fault === "kill-before-commit") {
    const session = openDbSession();
    try {
      await session.exec("BEGIN;");
      // The monotonicity/identity guard runs first inside the open transaction, then everything up
      // to and including the replace is applied and CONFIRMED (via the marker protocol) — then the
      // process is killed BEFORE any COMMIT is ever sent. Postgres rolls back the whole transaction
      // when the backend's connection drops.
      for (const statement of [guard, pendingGuard, ...statements]) {
        await session.exec(statement);
      }
      session.hardKill();
      return { committed: false, crashed: true, reason: "simulated crash: process killed after staging the replace but strictly before COMMIT" };
    } catch (error) {
      session.hardKill();
      throw error;
    }
  }

  if (fault === "sql-fail-mid-install") {
    // A genuine local SQL error injected AFTER the new data has been fully written into
    // delivery_replica inside the open transaction (so this proves atomicity even when the bad
    // statement lands late), but BEFORE COMMIT — the whole transaction aborts and rolls back.
    const idx = statements.indexOf("DELETE FROM delivery_replica;");
    const withFault = [...statements];
    withFault.splice(idx + 2, 0, "INSERT INTO delivery_replica(entity_id, golden_version, schema_version, published_at, projection_revision, contract_revision, data) VALUES (NULL, 0, 0, now(), 0, 0, '{}'::jsonb);");
    const script = ["BEGIN;", guard, pendingGuard, ...withFault, "COMMIT;"].join("\n");
    const result = oneShotPsql(script, { allowFail: true });
    if (result.status === 0) throw new Error("sql-fail-mid-install: the deliberately invalid statement did not fail (test harness bug)");
    return { committed: false, failed: true, reason: `local SQL error mid-install: ${result.out.split("\n").find((l) => /ERROR/i.test(l)) ?? result.out}` };
  }

  // The durable pending-ack row (if any) is written INSIDE this same transaction, so the recovery
  // identity commits atomically with the replace: there is no window where the replica is installed
  // but the durable key is missing (nor vice-versa).
  const script = ["BEGIN;", guard, pendingGuard, ...statements, ...(pendingStatement ? [pendingStatement] : []), "COMMIT;"].join("\n");
  const result = oneShotPsql(script, { allowFail: true });
  if (result.status === 0) return { committed: true };
  const refusal = guardRefusal(result.out);
  if (refusal) {
    // A fail-closed guard refusal: a stale generation / different subscription-entity identity
    // (replica-guard), OR an unresolved pending ack from a concurrent install (pending-guard). The
    // transaction aborted with NO replace; the caller sends NO acknowledgement. A pending-guard refusal
    // additionally leaves the competitor's durable pending ack intact for its owner's same-key recovery.
    return { committed: false, refused: true, pendingConflict: /pending-guard:/.test(result.out), reason: refusal };
  }
  // Any other local failure is a genuine unexpected error — fail loud.
  throw new Error(`unexpected local install failure: ${result.out}`);
}

// ------------------------------------------------------------------ main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!KNOWN_FAULTS.has(FAULT)) usageError(`unknown DELIVERY_FAULT: ${FAULT}`);

  log(`subscription=${args.subscription} snapshot=${args.snapshot ?? "(current)"} build=${args.build} fault=${FAULT || "(none)"}`);
  const token = await getToken();

  // DURABLE ACK RECOVERY (runs BEFORE any new install). An unresolved pending acknowledgement from a
  // prior run (its response lost, or a crash after the local commit) is replayed under its SAME durable
  // Idempotency-Key + exact body. The DB ack is idempotent on key+body, so the server converges on the
  // one already-recorded (or now-recorded) ack — never a duplicate. A new snapshot is NEVER silently
  // installed over an unresolved pending ack: this invocation resolves the pending ack and returns; the
  // orchestrator re-invokes to do the next install once the slate is clean.
  const pending = readPendingAck();
  if (pending) {
    log(`durable pending acknowledgement found (key ${pending.key}, snapshot ${pending.snapshotId}); replaying under the SAME key/body before any new install`);
    let recStatus = null;
    let recError = null;
    try {
      const res = await acknowledge(pending.snapshotId, token, pending.body, pending.key);
      recStatus = res.status;
    } catch (error) {
      recError = error.message;
    }
    if (recStatus === 202) {
      clearPendingAck({ key: pending.key, snapshotId: pending.snapshotId, subscriptionId: pending.subscriptionId, body: pending.body });
      log(`pending acknowledgement recovered -> HTTP 202; the server converged on the same acknowledgement (no duplicate). Pending cleared.`);
      emit({ ok: true, outcome: "ACK_RECOVERED", snapshotId: pending.snapshotId, subscriptionId: pending.subscriptionId, idempotencyKey: pending.key, ack: { attempted: true, status: 202, outcome: pending.body.outcome } });
      return;
    }
    const detail = recError ? `transport failure: ${recError}` : `non-202 HTTP ${recStatus}`;
    log(`FAIL-LOUD: pending acknowledgement still unconfirmed (${detail}); replica retained, pending kept, NOT installing a new snapshot over it; outcome=INSTALLED_UNACKNOWLEDGED`);
    process.exitCode = 1;
    emit({ ok: false, outcome: "INSTALLED_UNACKNOWLEDGED", installedLocally: true, unresolvedPending: true, snapshotId: pending.snapshotId, subscriptionId: pending.subscriptionId, idempotencyKey: pending.key, ack: { attempted: true, status: recStatus, error: recError, outcome: "UNACKNOWLEDGED" } });
    return;
  }

  _tLast = _mono();
  let rawManifest = await resolveManifest(args, token);
  _lap("manifest");
  log(`manifest snapshot=${rawManifest.snapshotId} generation=${rawManifest.generation} parts=${rawManifest.partCount} items=${rawManifest.itemCount}`);

  if (FAULT === "manifest-snapshot-id") {
    // Rewrite the RESOLVED manifest's snapshotId so its identity no longer matches --snapshot, in
    // isolation from the subscriptionId branch (subscriptionId stays correct). Substitute a real
    // alternate snapshot of the SAME subscription when supplied, so that disabling the binding check
    // makes the un-requested snapshot download+install cleanly (the mutation battery's RED path);
    // otherwise a random id (the enabled-check path rejects before any download, so it is unused).
    const forged = FAULT_ALT_SNAPSHOT || randomUUID();
    log(`FAULT manifest-snapshot-id: rewriting resolved manifest snapshotId ${rawManifest.snapshotId} -> ${forged}`);
    rawManifest = { ...rawManifest, snapshotId: forged };
  }

  const bindingError = manifestBindingError(args, rawManifest);
  if (bindingError) {
    log(`REJECTED at manifest binding (fail-closed, before any download or local write): ${bindingError}`);
    emit({ ok: true, outcome: "REJECTED", stage: "binding", reason: bindingError, snapshotId: rawManifest.snapshotId, subscriptionId: args.subscription, acked: false });
    return;
  }

  // Start-window guard: BEFORE any download or local write, ensure enough of the published
  // retention guarantee remains to safely complete the install; otherwise re-resolve/build
  // current. The bound snapshot is only abandoned for a same-subscription current.
  rawManifest = applyRetentionFault(rawManifest);
  const guarded = await ensureStartWindow(args, rawManifest, token);
  if (guarded.insufficient) {
    log(`REJECTED at start-window guard (fail-closed): no snapshot with >= ${START_WINDOW_SECONDS}s of guaranteed window is available; nothing downloaded, replica/meta unchanged, no ack`);
    emit({ ok: true, outcome: "REJECTED", stage: "start-window", reason: `insufficient retention window (< ${START_WINDOW_SECONDS}s) and no sufficient current available`, snapshotId: rawManifest.snapshotId, subscriptionId: args.subscription, acked: false });
    return;
  }
  if (guarded.switched) {
    log(`start-window guard switched the install target to snapshot ${guarded.manifest.snapshotId} (generation ${guarded.manifest.generation})`);
    rawManifest = guarded.manifest;
  }

  _tLast = _mono();
  const downloaded = [];
  for (const part of [...rawManifest.parts].sort((a, b) => a.partNumber - b.partNumber)) {
    downloaded.push(await downloadPart(rawManifest.snapshotId, part.partNumber, token));
  }
  _lap("download");
  log(`downloaded ${downloaded.length} real part(s) from the server`);

  const { manifest, partsData } = applyFault(FAULT, rawManifest, downloaded);

  let stream;
  try {
    stream = verifyByteLevel(manifest, partsData);
    _lap("byteVerify");
  } catch (error) {
    log(`REJECTED at byte-level verification (fail-closed, before any JSON parse): ${error.message}`);
    emit({ ok: true, outcome: "REJECTED", stage: "byte-level", reason: error.message, snapshotId: rawManifest.snapshotId, subscriptionId: args.subscription, acked: false });
    return;
  }

  let items;
  try {
    items = verifyStructural(manifest, stream);
    _lap("structuralVerify");
  } catch (error) {
    log(`REJECTED at structural verification (fail-closed, after byte-level passed): ${error.message}`);
    emit({ ok: true, outcome: "REJECTED", stage: "structural", reason: error.message, snapshotId: rawManifest.snapshotId, subscriptionId: args.subscription, acked: false });
    return;
  }
  log(`byte-level + structural verification passed: ${items.length} item(s)`);

  // Durable acknowledgement identity — generated BEFORE the install so the Idempotency-Key and the
  // exact body commit ATOMICALLY inside the install transaction (see installAtomically). A --no-ack
  // run writes no pending row and sends no ack; the FAILED path (a rolled-back install) has no durable
  // pending because there is no committed local install to tie it to.
  const ackPlan = args.noAck ? null : {
    idempotencyKey: randomUUID(), snapshotId: rawManifest.snapshotId,
    subscriptionId: rawManifest.subscriptionId, body: ackBody("INSTALLED"),
  };
  const pendingStatement = ackPlan ? pendingAckInsertStatement(ackPlan) : null;
  _tLast = _mono();
  const install = await installAtomically(rawManifest, items, FAULT, pendingStatement);
  _lap("atomicInstall");

  if (!install.committed) {
    log(`local install did NOT commit: ${install.reason}`);
    let ackResult = { attempted: false };
    if (install.failed && !args.noAck) {
      // The install rolled back (no committed replica), so the FAILED ack has no durable pending row;
      // it is a best-effort report under a fresh key. A lost FAILED ack simply re-runs the whole install.
      const res = await acknowledge(rawManifest.snapshotId, token, ackBody("FAILED", "LOCAL_INSTALL_SQL_ERROR", install.reason.slice(0, 1900)), randomUUID());
      ackResult = { attempted: true, status: res.status, outcome: "FAILED" };
      log(`sent FAILED acknowledgement -> HTTP ${res.status}`);
    } else {
      log("NO acknowledgement sent (crash-simulation, replica/pending-guard refusal, or --no-ack)");
    }
    emit({
      ok: true,
      // A genuine local SQL error is an INSTALL_FAILED (a FAILED ack is a true report); a crash or a
      // fail-closed replica/pending-guard refusal is a REJECTED with NO acknowledgement of any outcome.
      outcome: install.failed ? "INSTALL_FAILED" : "REJECTED",
      stage: install.pendingConflict ? "local-install-pending-guard" : install.refused ? "local-install-guard" : "local-install",
      // A pending-guard refusal specifically means a concurrent install already holds an unresolved
      // durable pending ack; this process installed nothing over it (replica/meta unchanged) and the
      // competitor's pending is left intact for its owner's same-key recovery.
      pendingConflict: install.pendingConflict === true,
      reason: install.reason,
      snapshotId: rawManifest.snapshotId, subscriptionId: args.subscription, ack: ackResult,
    });
    return;
  }

  log(`local atomic replace committed: ${items.length} row(s) now in delivery_replica`);
  const installed = {
    snapshotId: rawManifest.snapshotId, subscriptionId: rawManifest.subscriptionId, generation: rawManifest.generation,
    itemCount: items.length, entityIds: items.map((item) => item.entityId),
  };

  if (args.noAck) {
    log("NO acknowledgement sent (--no-ack)");
    emit({ ok: true, outcome: "INSTALLED", ...installed, ack: { attempted: false }, ...(TIMING ? { timings: _timings } : {}) });
    return;
  }

  // The local commit is DONE (replica AND the durable pending-ack row committed atomically) and is
  // NEVER rolled back from here. The ack is sent under the DURABLE key. Only an HTTP 202 clears the
  // pending row. A non-202 / transport failure keeps the durable pending row and becomes the
  // machine-distinguishable INSTALLED_UNACKNOWLEDGED outcome (ok:false, CLI exits NON-ZERO): the
  // replica is installed but the server was not confirmed, and a NEW process will replay the ack
  // under the SAME key/body (the DB ack is idempotent on key+body) without ever duplicating it.
  let ackStatus = null;
  let ackError = null;
  _tLast = _mono();
  try {
    const res = await acknowledge(rawManifest.snapshotId, token, ackPlan.body, ackPlan.idempotencyKey);
    ackStatus = res.status;
  } catch (error) {
    ackError = error.message;
  }
  _lap("ack");
  if (ackStatus === 202) {
    clearPendingAck({ key: ackPlan.idempotencyKey, snapshotId: ackPlan.snapshotId, subscriptionId: ackPlan.subscriptionId, body: ackPlan.body });
    log(`sent INSTALLED acknowledgement -> HTTP 202 (durable key ${ackPlan.idempotencyKey}); pending cleared`);
    emit({ ok: true, outcome: "INSTALLED", ...installed, idempotencyKey: ackPlan.idempotencyKey, ack: { attempted: true, status: 202, outcome: "INSTALLED" }, ...(TIMING ? { timings: _timings } : {}) });
    return;
  }
  const detail = ackError ? `transport failure: ${ackError}` : `non-202 HTTP ${ackStatus}`;
  log(`FAIL-LOUD: local install COMMITTED but acknowledgement was NOT confirmed (${detail}); replica retained, DURABLE pending ack kept (key ${ackPlan.idempotencyKey}) for a safe same-key retry; outcome=INSTALLED_UNACKNOWLEDGED`);
  process.exitCode = 1;
  emit({
    ok: false, outcome: "INSTALLED_UNACKNOWLEDGED", installedLocally: true, ...installed,
    idempotencyKey: ackPlan.idempotencyKey,
    ack: { attempted: true, status: ackStatus, error: ackError, outcome: "UNACKNOWLEDGED" },
  });
}

function emit(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// Run as a script; stay import-safe so the pure start-window guard functions can be unit-proven
// (899/900/901 boundary, env floor, missing/invalid) without executing an install.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    log(`FATAL: ${error.stack ?? error.message}`);
    emit({ ok: false, outcome: "ERROR", reason: error.message });
    process.exit(1);
  });
}

// The exact durable-pending-ack statement builders the install transaction is composed from, exported
// so the deterministic two-process ACK-recovery barrier (tools/delivery-ack-recovery-barrier.mjs)
// drives the SAME production SQL rather than a re-implementation: a mutation to any of these (the
// in-transaction pending guard, insert-only pending, compare-and-delete clear) reddens the barrier.
export { effectiveStartWindow, windowRemainingSeconds, startWindowSatisfied, START_WINDOW_SECONDS, START_WINDOW_FLOOR_SECONDS };
export { guardStatement, pendingGuardStatement, pendingAckInsertStatement, stagingAndReplaceStatements, clearPendingAckStatement, sqlLiteral };
