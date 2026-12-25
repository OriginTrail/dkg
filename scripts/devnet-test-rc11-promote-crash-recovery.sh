#!/usr/bin/env bash
#
# A node is killed while an async share (promote) job runs. After the restart
# the job has to finish and its triples have to be in shared memory.
#
# The queue leases a running job to its worker. A restarted daemon cannot tell
# whether that worker still lives somewhere, so it must leave the job alone
# while the lease is valid, and must take it over once the lease has ended. The
# lease lasts 15 minutes (`DEFAULT_LEASE_MS` in async-promote-queue-impl.ts)
# and the daemon has no setting for it, so this test has two phases that other
# suites can run between:
#
#   start    1. Edge node 5 creates an asset with some hundred triples, checks
#               that shared memory has none of them, and enqueues its share.
#            2. As soon as the job is `running`, SIGKILL for the worker and its
#               supervisor, so that nothing can drain or shut down.
#            3. Restart node 5. The job must still be `running`, under the
#               lease from before the kill. `queued`, `failed` or a second
#               start would mean that somebody took it over too early.
#            A worker that finishes before the kill leaves nothing to recover:
#            the phase tries again with a larger asset, three times at most,
#            and fails if it never caught a running job.
#   finish   4. Wait for what is left of the lease. The job must succeed.
#            5. Shared memory holds every triple of the asset.
#
# Usage: devnet-test-rc11-promote-crash-recovery.sh [start|finish]
#   Without an argument both phases run, about 17 minutes in all.
#   `start` alone takes under a minute and has not tested the recovery yet; run
#   `finish` on the same devnet afterwards. It fails without a `start` before it.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$REPO_ROOT/scripts"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
CURATOR_NODE=5
CG_ID="devnet-test"                       # already registered by devnet.sh
STATE_FILE="$DEVNET_DIR/rc11-promote-crash.json"
LEASE_SECONDS=900
AFTER_LEASE_SECONDS=180                   # to notice the ended lease and run the share
MAX_TRIES=3

log()  { echo "[rc11-promote-crash] $*"; }
warn() { echo "[rc11-promote-crash] WARN: $*" >&2; }
fail() { echo "[rc11-promote-crash] FAIL: $*" >&2; exit 1; }

node_dir()    { echo "$DEVNET_DIR/node$1"; }
node_token()  { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()   { echo $((API_PORT_BASE + $1 - 1)); }

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token=$(node_token "$node")
  local -a curl_args=(-sS --max-time 30 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$data" ] && curl_args+=(-d "$data")
  curl_args+=("http://127.0.0.1:${port}${path}")
  curl "${curl_args[@]}"
}
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
AUTH=$(node_token "$CURATOR_NODE")
# shellcheck source=devnet-sharing-helpers.sh
source "$SCRIPT_DIR/devnet-sharing-helpers.sh"

job_view() { api_call "$CURATOR_NODE" GET "/api/knowledge-assets/swm/share-jobs/$1"; }

# Once node 5 was killed, every end of this script leaves it running and known to
# the other nodes again: the suites after this one count on a whole network.
node_killed=0
restore_node() {
  local status=$?
  [ "$node_killed" = 1 ] || return 0
  node_killed=0
  if ! (
    . "$SCRIPT_DIR/devnet-lib.sh"
    node_up "$CURATOR_NODE" || "$SCRIPT_DIR/devnet.sh" restart-node "$CURATOR_NODE" 2>&1 | sed 's/^/[devnet]   /'
    rejoin_node "$CURATOR_NODE"
  ); then
    echo "[rc11-promote-crash] FAIL: node $CURATOR_NODE is not back in the network" >&2
    [ "$status" -ne 0 ] || exit 1
  fi
}
trap restore_node EXIT

# How many of the asset's triples node 5 reads from shared memory. In a complete
# run the suite before this one may have restarted node 5, so it gets time.
shared_triples() { # <stamp of the asset>
  local deadline=$(( $(date +%s) + 180 ))
  until read_shared_triples "$1"; do
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 5
  done
}
read_shared_triples() { # <stamp of the asset>
  sharing_api_observe "$(node_port "$CURATOR_NODE")" \
    "SELECT DISTINCT ?s ?o WHERE { ?s <http://schema.org/name> ?o . FILTER(STRSTARTS(STR(?s), \"urn:rc11-promote-crash/$1/\")) }" \
    s rows "{\"contextGraphId\":\"$CG_ID\",\"view\":\"shared-working-memory\"}"
}

# ---------------------------------------------------------------------------
# start: one try. Status 0: the job was interrupted and is still running after
# the restart. Status 1: the worker finished first.
# ---------------------------------------------------------------------------
interrupt_a_share() { # <try> <triples>
  local stamp name count="$2" resp job_id state="" view="" deadline started_at
  local supervisor_pid worker_pid gone_at
  stamp="$(date +%s)-$1"
  name="rc11-promote-crash-$stamp"

  resp=$(api_call "$CURATOR_NODE" POST /api/knowledge-assets "{\"contextGraphId\":\"$CG_ID\",\"name\":\"$name\"}")
  [ -n "$(devnet_json_field "$resp" '.assertionUri')" ] || fail "create returned no assertionUri: $resp"
  resp=$(api_call "$CURATOR_NODE" POST "/api/knowledge-assets/$name/wm/write" "$(
    CG_ID="$CG_ID" STAMP="$stamp" COUNT="$count" node -e '
      const { CG_ID, STAMP, COUNT } = process.env;
      console.log(JSON.stringify({ contextGraphId: CG_ID, quads: Array.from({ length: Number(COUNT) }, (_, i) => ({
        subject: `urn:rc11-promote-crash/${STAMP}/item${i}`,
        predicate: "http://schema.org/name", object: `"Item${i}"`, graph: "" })) }));')")
  [ "$(devnet_json_field "$resp" '.written')" = "$count" ] || fail "expected $count triples written: ${resp:0:300}"
  resp=$(shared_triples "$stamp") || fail "node $CURATOR_NODE cannot read its shared memory"
  [ "$resp" = "0" ] || fail "shared memory holds $resp triples of $name before it was shared"
  log "try $1: $name has $count triples in working memory, none in shared memory"

  # Read before the race: nothing may stand between `running` and the kill.
  supervisor_pid=$(cat "$(node_dir "$CURATOR_NODE")/devnet.pid" 2>/dev/null) || fail "node $CURATOR_NODE has no devnet.pid"
  worker_pid=$(cat "$(node_dir "$CURATOR_NODE")/daemon.pid" 2>/dev/null) || fail "node $CURATOR_NODE has no daemon.pid"
  kill -0 "$worker_pid" 2>/dev/null || fail "worker pid $worker_pid is not running"

  resp=$(api_call "$CURATOR_NODE" POST "/api/knowledge-assets/$name/swm/share-async" \
    "{\"contextGraphId\":\"$CG_ID\",\"entities\":\"all\"}")
  job_id=$(devnet_json_field "$resp" '.jobId') || job_id=""
  [ -n "$job_id" ] || fail "enqueue returned no jobId: $resp"
  deadline=$(( $(date +%s) + 15 ))
  while :; do
    view=$(job_view "$job_id" 2>/dev/null) || view=""
    case "$view" in
      *'"state":"running"'*) break ;;
      *'"state":"succeeded"'*) log "try $1: the worker finished before the kill"; return 1 ;;
      *'"state":"failed'*) fail "job $job_id failed before the kill: $view" ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] || fail "job $job_id did not start within 15s: $view"
  done
  node_killed=1
  kill -9 "$worker_pid" "$supervisor_pid" 2>/dev/null || warn "kill -9 reported a missing process"
  started_at=$(devnet_json_field "$view" '.startedAt')
  log "try $1: job $job_id was running since $started_at; SIGKILL to worker $worker_pid and supervisor $supervisor_pid"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$worker_pid" 2>/dev/null || kill -0 "$supervisor_pid" 2>/dev/null || break
    sleep 0.5
  done
  ! kill -0 "$worker_pid" 2>/dev/null || fail "worker $worker_pid is still there 5s after SIGKILL"
  ! kill -0 "$supervisor_pid" 2>/dev/null || fail "supervisor $supervisor_pid is still there 5s after SIGKILL"
  gone_at=$(node -e 'console.log(Date.now())')

  "$SCRIPT_DIR/devnet.sh" restart-node "$CURATOR_NODE" 2>&1 | sed 's/^/[devnet]   /'
  deadline=$(( $(date +%s) + 60 ))
  until view=$(job_view "$job_id" 2>/dev/null) && state=$(devnet_json_field "$view" '.state' 2>/dev/null) && [ -n "$state" ]; do
    [ "$(date +%s)" -lt "$deadline" ] || fail "node $CURATOR_NODE does not report job $job_id after its restart: $view"
    sleep 0.5
  done
  log "try $1: after the restart: $view"
  if [ "$state" = "succeeded" ] && VIEW="$view" GONE_AT="$gone_at" node -e '
    process.exit(Date.parse(JSON.parse(process.env.VIEW).finishedAt) <= Number(process.env.GONE_AT) ? 0 : 1);'; then
    log "try $1: the worker finished before the kill reached it"
    return 1
  fi
  [ "$state" = "running" ] || fail "job $job_id is '$state' although its lease from before the restart is still valid"
  [ "$(devnet_json_field "$view" '.startedAt')" = "$started_at" ] \
    || fail "job $job_id was started again although its lease from before the restart is still valid"

  JOB_ID="$job_id" STAMP="$stamp" COUNT="$count" STARTED_AT="$started_at" STATE_FILE="$STATE_FILE" node -e '
    const { JOB_ID, STAMP, COUNT, STARTED_AT, STATE_FILE } = process.env;
    require("fs").writeFileSync(STATE_FILE, JSON.stringify({ jobId: JOB_ID, stamp: STAMP, count: Number(COUNT),
      startedAt: STARTED_AT, restartedAt: new Date().toISOString() }));'
  log "✓ job $job_id survived the kill and is still leased to the worker from before it"
}

start_phase() {
  local try
  rm -f "$STATE_FILE"
  for try in $(seq 1 "$MAX_TRIES"); do
    if interrupt_a_share "$try" $((try * 200)); then return 0; fi
  done
  fail "the worker finished before the kill in all $MAX_TRIES tries: no crash was tested"
}

# ---------------------------------------------------------------------------
# finish: the lease ends, the job runs again, its triples arrive.
# ---------------------------------------------------------------------------
finish_phase() {
  local state job_id stamp count view="" job_state="" wait_seconds deadline triples
  [ -f "$STATE_FILE" ] || fail "no interrupted job on this devnet ($STATE_FILE is missing): run the start phase first"
  state=$(cat "$STATE_FILE")
  job_id=$(devnet_json_field "$state" '.jobId')
  stamp=$(devnet_json_field "$state" '.stamp')
  count=$(devnet_json_field "$state" '.count')
  wait_seconds=$(STATE="$state" LIMIT=$((LEASE_SECONDS + AFTER_LEASE_SECONDS)) node -e '
    const { STATE, LIMIT } = process.env;
    const left = Date.parse(JSON.parse(STATE).startedAt) / 1000 + Number(LIMIT) - Date.now() / 1000;
    console.log(Math.max(30, Math.ceil(left)));')
  log "Waiting for job $job_id, at most ${wait_seconds}s (its lease ends ${LEASE_SECONDS}s after its start)..."
  deadline=$(( $(date +%s) + wait_seconds ))
  while :; do
    view=$(job_view "$job_id" 2>/dev/null) || view=""
    job_state=$(devnet_json_field "$view" '.state' 2>/dev/null) || job_state=""
    case "$job_state" in
      succeeded) break ;;
      failed|cancelled) fail "job $job_id ended as '$job_state' after its lease: $view" ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] \
      || fail "job $job_id has not finished $((LEASE_SECONDS + AFTER_LEASE_SECONDS))s after its start; seen last: ${view:-no answer}"
    sleep 5
  done
  log "job after its lease: $view"
  VIEW="$view" STATE="$state" LEASE="$LEASE_SECONDS" node -e '
    const view = JSON.parse(process.env.VIEW), state = JSON.parse(process.env.STATE);
    const leaseEnd = Date.parse(state.startedAt) + Number(process.env.LEASE) * 1000;
    process.exit(Date.parse(view.finishedAt) >= leaseEnd ? 0 : 1);' \
    || fail "job $job_id finished before its lease from before the kill had ended: $view"
  triples=$(shared_triples "$stamp") || fail "node $CURATOR_NODE cannot read its shared memory"
  [ "$triples" = "$count" ] || fail "job $job_id succeeded, but shared memory holds $triples of its $count triples"
  rm -f "$STATE_FILE"
  log "✓ job $job_id succeeded after its lease; shared memory holds all $count triples"
}

case "${1:-all}" in
  start)
    start_phase
    log "START PHASE DONE. Whether the job finishes and its triples arrive is for the second half: run '$0 finish'."
    ;;
  finish)
    finish_phase
    log "rc.11 async share, crash and recovery: PASS"
    ;;
  all)
    start_phase
    finish_phase
    log "rc.11 async share, crash and recovery: PASS"
    ;;
  *) fail "usage: $0 [start|finish]" ;;
esac
