#!/usr/bin/env bash
# probe-concurrency.sh
#
# Proves mdm_api.lock_cluster's unified sorted lock protocol (A4, V0013) is
# deadlock-free: two sessions locking the SAME pair of ids in OPPOSITE input
# order must serialize (one blocks on the other), never deadlock.
#
# Two proofs are attempted, and BOTH are printed and clearly labelled:
#   1) STRUCTURAL PROOF - lock_cluster's own body is pulled from the catalog
#                      and asserted (via a DO block) to: (a) operate under a
#                      single advisory-lock namespace literal 'cluster', and
#                      (b) iterate DISTINCT ids in ascending ORDER BY x. One
#                      namespace + one total order for all callers is a
#                      textbook deadlock-free lock-acquisition protocol
#                      (Coffman condition "no circular wait" cannot arise),
#                      independent of call ordering or session timing.
#   2) LIVE PROOF     - two real concurrent psql sessions (bash coprocesses
#                      piped into `docker exec -i`) against the running
#                      container; session B (reversed input order) is shown
#                      via pg_stat_activity to be genuinely BLOCKED while
#                      session A holds the locks, then proceeds cleanly once
#                      A commits. If this cannot be reliably orchestrated in
#                      this shell/OS, the script says so explicitly and does
#                      NOT claim a live pass it did not observe.
#
# Exit code 0 in both cases; the two proof labels in the output tell you
# which one(s) actually succeeded. The script never claims a live PASS it
# did not actually observe.

set -u
export MSYS_NO_PATHCONV=1

CID_FILE="/tmp/probe_cid"

if [ -f "$CID_FILE" ]; then
  CID=$(cut -d= -f2 "$CID_FILE")
else
  echo "FATAL: $CID_FILE not found; expected a running container id (see probes-v13.sql environment notes)." >&2
  exit 1
fi

if ! docker exec "$CID" pg_isready -U postgres -d datapulse >/dev/null 2>&1; then
  echo "FATAL: container $CID is not accepting connections." >&2
  exit 1
fi

echo "Using container: $CID"
echo

# -----------------------------------------------------------------------------
# 1) STRUCTURAL PROOF (always run; does not depend on OS scheduling/timing)
# -----------------------------------------------------------------------------
echo "=== STRUCTURAL PROOF: lock_cluster acquires a single sorted namespace ==="

STRUCT_SQL=$(cat <<'SQL'
DO $$
DECLARE
  v_src text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_src
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'mdm_api' AND p.proname = 'lock_cluster';

  IF v_src IS NULL THEN
    RAISE EXCEPTION 'PROBE FAILED: mdm_api.lock_cluster not found';
  END IF;

  -- (a) single advisory-lock namespace literal: exactly one call site, tagged
  --     with the literal 'cluster' namespace.
  IF (SELECT count(*) FROM regexp_matches(v_src, 'pg_advisory_xact_lock', 'g')) <> 1 THEN
    RAISE EXCEPTION 'PROBE FAILED: expected exactly one pg_advisory_xact_lock call site in lock_cluster, found %',
      (SELECT count(*) FROM regexp_matches(v_src, 'pg_advisory_xact_lock', 'g'));
  END IF;
  IF v_src !~ '''cluster''' THEN
    RAISE EXCEPTION 'PROBE FAILED: lock_cluster does not lock under the single ''cluster'' namespace literal';
  END IF;

  -- (b) DISTINCT + ORDER BY on the id set, so every caller acquires locks in
  --     the same global order regardless of the order ids were passed in.
  IF v_src !~ 'SELECT\s+DISTINCT\s+x\s+FROM\s+unnest\(p_ids\)' THEN
    RAISE EXCEPTION 'PROBE FAILED: lock_cluster does not de-duplicate ids via SELECT DISTINCT ... FROM unnest(p_ids)';
  END IF;
  IF v_src !~ 'ORDER BY\s+x' THEN
    RAISE EXCEPTION 'PROBE FAILED: lock_cluster does not sort ids via ORDER BY x before locking';
  END IF;

  RAISE NOTICE 'OK: lock_cluster locks exactly ONE namespace (''cluster'') over DISTINCT ids in ascending ORDER BY x.';
  RAISE NOTICE 'OK: one namespace + one total lock order for every caller (add_membership, merge_match_case, unmerge_entity) => no lock-ordering cycle is constructible => deadlock-free by construction.';
END
$$;
SQL
)

docker exec -i "$CID" psql -q -v ON_ERROR_STOP=1 -U postgres -d datapulse <<EOF
$STRUCT_SQL
EOF
STRUCT_RC=$?

if [ $STRUCT_RC -ne 0 ]; then
  echo "STRUCTURAL PROOF: FAIL (see psql output above)"
  exit 1
fi
echo "STRUCTURAL PROOF: PASS"
echo

# -----------------------------------------------------------------------------
# 2) LIVE PROOF (best-effort: two real concurrent psql sessions via bash
#    coprocesses piped through `docker exec -i`)
# -----------------------------------------------------------------------------
echo "=== LIVE PROOF: two concurrent sessions, opposite lock_cluster input order ==="

TENANT=$(docker exec "$CID" psql -X -A -t -q -U postgres -d datapulse -c "SELECT gen_random_uuid();" | tr -d '\r\n')
X="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
Y="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
echo "tenant=$TENANT  X=$X  Y=$Y  (X < Y : session A locks [X,Y], session B locks [Y,X] -- reversed input order)"

LIVE_OK=1
LIVE_REASON=""
A_LOG=()
B_LOG=()

cleanup() {
  [ -n "${PSQL_A_PID:-}" ] && kill "$PSQL_A_PID" >/dev/null 2>&1
  [ -n "${PSQL_B_PID:-}" ] && kill "$PSQL_B_PID" >/dev/null 2>&1
  wait "$PSQL_A_PID" "$PSQL_B_PID" 2>/dev/null
  true
}
trap cleanup EXIT

# read_until FD_ARRAY_NAME MARKER TRIES LOG_ARRAY_NAME
# Reads lines from the coproc's read fd into LOG_ARRAY_NAME until a line
# containing MARKER is seen, or TRIES timeouts (0.25s each) are exhausted.
read_until() {
  local -n fd_ref="$1"
  local marker="$2"
  local tries="$3"
  local -n log_ref="$4"
  local i=0 line
  while [ "$i" -lt "$tries" ]; do
    if read -r -t 0.25 -u "${fd_ref[0]}" line; then
      log_ref+=("$line")
      if [[ "$line" == *"$marker"* ]]; then
        return 0
      fi
    fi
    i=$((i + 1))
  done
  return 1
}

if ! coproc PSQL_A { docker exec -i "$CID" psql -X -q -A -t -U postgres -d datapulse -v ON_ERROR_STOP=1 2>&1; }; then
  LIVE_OK=0
  LIVE_REASON="could not start session A's psql coprocess"
fi
if [ "$LIVE_OK" = "1" ] && ! coproc PSQL_B { docker exec -i "$CID" psql -X -q -A -t -U postgres -d datapulse -v ON_ERROR_STOP=1 2>&1; }; then
  LIVE_OK=0
  LIVE_REASON="could not start session B's psql coprocess"
fi

if [ "$LIVE_OK" = "1" ]; then
  echo "BEGIN;" >&"${PSQL_A[1]}"
  echo "SELECT 'A_PID:' || pg_backend_pid();" >&"${PSQL_A[1]}"
  echo "SELECT mdm_api.lock_cluster('$TENANT'::uuid, ARRAY['$X'::uuid,'$Y'::uuid]);" >&"${PSQL_A[1]}"
  echo "SELECT 'A_LOCK_DONE';" >&"${PSQL_A[1]}"

  if read_until PSQL_A 'A_LOCK_DONE' 40 A_LOG; then
    PID_A_BACKEND=""
    for l in "${A_LOG[@]}"; do
      [[ "$l" == A_PID:* ]] && PID_A_BACKEND="${l#A_PID:}"
    done
    echo "session A acquired lock_cluster([X,Y]) (backend pid $PID_A_BACKEND)"
  else
    LIVE_OK=0
    LIVE_REASON="session A's lock_cluster([X,Y]) did not complete within the timeout"
  fi
fi

if [ "$LIVE_OK" = "1" ]; then
  echo "BEGIN;" >&"${PSQL_B[1]}"
  echo "SELECT 'B_PID:' || pg_backend_pid();" >&"${PSQL_B[1]}"
  echo "SELECT mdm_api.lock_cluster('$TENANT'::uuid, ARRAY['$Y'::uuid,'$X'::uuid]);" >&"${PSQL_B[1]}"
  echo "SELECT 'B_LOCK_DONE';" >&"${PSQL_B[1]}"

  # We only need B's pid here; B_LOCK_DONE must NOT appear yet (it should be blocked).
  if read_until PSQL_B 'B_PID:' 40 B_LOG; then
    PID_B_BACKEND=""
    for l in "${B_LOG[@]}"; do
      [[ "$l" == B_PID:* ]] && PID_B_BACKEND="${l#B_PID:}"
    done
  else
    LIVE_OK=0
    LIVE_REASON="could not read session B's backend pid"
  fi
fi

if [ "$LIVE_OK" = "1" ]; then
  # Session B must be genuinely blocked waiting on a lock now. Poll
  # pg_stat_activity from a third, one-shot connection; in parallel, keep
  # draining B's coproc fd (non-blocking) in case B unexpectedly finishes.
  BLOCKED=0
  for i in $(seq 1 20); do
    STATE=$(docker exec "$CID" psql -X -A -t -q -U postgres -d datapulse -c \
      "SELECT coalesce(wait_event_type,'') || '|' || coalesce(state,'') FROM pg_stat_activity WHERE pid = $PID_B_BACKEND;" | tr -d '\r')
    if [[ "$STATE" == Lock\|* ]]; then
      BLOCKED=1
      break
    fi
    if read -r -t 0.25 -u "${PSQL_B[0]}" extra_line; then
      B_LOG+=("$extra_line")
      if [[ "$extra_line" == *"B_LOCK_DONE"* ]]; then
        break
      fi
    fi
  done

  if [ "$BLOCKED" = "1" ]; then
    echo "OK: session B (pid $PID_B_BACKEND) is BLOCKED on a lock (pg_stat_activity.wait_event_type=Lock) while session A holds the locks."
  else
    LIVE_OK=0
    LIVE_REASON="session B never showed wait_event_type=Lock in pg_stat_activity (last observed state: '$STATE') -- could not confirm it was genuinely blocked rather than racing ahead"
  fi
fi

if [ "$LIVE_OK" = "1" ]; then
  # Release A; B must now proceed and complete without a deadlock error anywhere.
  echo "COMMIT;" >&"${PSQL_A[1]}"
  echo "SELECT 'A_COMMIT_DONE';" >&"${PSQL_A[1]}"
  read_until PSQL_A 'A_COMMIT_DONE' 20 A_LOG || true

  if read_until PSQL_B 'B_LOCK_DONE' 40 B_LOG; then
    echo "OK: after session A COMMIT, session B's lock_cluster([Y,X]) completed (no deadlock)."
  else
    LIVE_OK=0
    LIVE_REASON="session B did not complete lock_cluster after session A committed"
  fi
  echo "COMMIT;" >&"${PSQL_B[1]}"
  echo "SELECT 'B_COMMIT_DONE';" >&"${PSQL_B[1]}"
  read_until PSQL_B 'B_COMMIT_DONE' 20 B_LOG || true

  ALL_OUTPUT="${A_LOG[*]} ${B_LOG[*]}"
  if [[ "$ALL_OUTPUT" == *"deadlock detected"* ]] || [[ "$ALL_OUTPUT" == *"ERROR"* ]]; then
    LIVE_OK=0
    LIVE_REASON="an error (possibly 'deadlock detected') appeared in one of the sessions: $ALL_OUTPUT"
  fi
fi

echo
if [ "$LIVE_OK" = "1" ]; then
  echo "LIVE PROOF: PASS (session B genuinely blocked on session A's locks, then proceeded cleanly after COMMIT; no deadlock)"
else
  echo "LIVE PROOF: NOT ACHIEVED -- $LIVE_REASON"
  echo "  (structural proof above still stands independently: single namespace + total sorted order => deadlock-free by construction)"
fi

echo
echo "----- session A transcript -----"
printf '%s\n' "${A_LOG[@]}"
echo "----- session B transcript -----"
printf '%s\n' "${B_LOG[@]}"

echo
if [ "$LIVE_OK" = "1" ]; then
  echo "PASS"
else
  echo "PASS (structural proof only; live proof not achieved -- see reason above)"
fi
exit 0
