#!/usr/bin/env bash
#
# A core node is told to stop (SIGTERM) while it is signing storage
# acknowledgements for somebody else's publishes.
#
# The daemon guarantees that it ends within 15 s of a SIGTERM: it aborts its
# open protocol reads and closes its stores, and a hard timer forces the exit
# if that hangs. The shape comes from a core that got its SIGTERM during a read
# in the StorageACK responder: the read never ended, the shutdown never
# finished, and only `kill -9` helped.
#
# Flow:
#   1. Edge node 5 publishes 15 assets, five at a time. Every publish asks
#      cores 1-4 for acknowledgements and needs three.
#   2. Wait until core 2 has signed at least once and is being asked again:
#      node 5's log shows an open acknowledgement round that core 2 has not
#      answered yet. Then SIGTERM core 2's worker (`daemon.pid`). Its detached
#      supervisor (`devnet.pid`) has no signal handler; a signal there would
#      leave the node running.
#   3. The worker, its supervisor and the API port must all be gone, the worker
#      within 15 s, and the supervisor must have recorded exit code 0. An exit
#      forced by the timer has another code and fails the suite.
#   4. While core 2 is down the three others still make a quorum, so publishes
#      must go on being confirmed, without any acknowledgement from core 2. A
#      publish that was refused in between must leave its asset publishable:
#      the same request, sent again once core 2 is back, has to confirm.
#   5. Restart core 2: exactly one supervisor and one worker of it may run.
#
# Exit 0 only if all of that holds.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
API_PORT_BASE="${API_PORT_BASE:-9201}"

LOAD_NODE=5            # edge node that publishes
TARGET_NODE=2          # core node that is stopped
PIPELINES=5
ASSETS_PER_PIPELINE=3
TOTAL=$((PIPELINES * ASSETS_PER_PIPELINE))
SHUTDOWN_LIMIT_MS=15000

log()  { echo "[rc11-shutdown] $*"; }
warn() { echo "[rc11-shutdown] WARN: $*" >&2; }
fail() { echo "[rc11-shutdown] FAIL: $*" >&2; exit 1; }

node_dir()    { echo "$DEVNET_DIR/node$1"; }
node_token()  { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()   { echo $((API_PORT_BASE + $1 - 1)); }
node_log()    { echo "$(node_dir "$1")/daemon.log"; }
line_count()  { wc -l < "$1" | tr -d ' '; }

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token=$(node_token "$node")
  local -a curl_args=(-sS --max-time 300 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$data" ] && curl_args+=(-d "$data")
  curl_args+=("http://127.0.0.1:${port}${path}")
  curl "${curl_args[@]}"
}

# `date +%s%N` is a GNU coreutils extension; BSD `date` (macOS) emits
# `1779776638N` literally. Use node for portable millisecond clocks.
now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }

# Nothing listens on the port: curl's exit code 7 (could not connect). Any
# other outcome, a timeout included, means that something still holds it.
port_closed() {
  local rc=0
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$(node_port "$1")/api/status" || rc=$?
  [ "$rc" -eq 7 ]
}

# "<supervisors> <workers>" of node $1 that are running, whatever the PID files
# say: devnet.sh's own process discovery, which goes by each process's DKG_HOME.
node_daemons() {
  local pids pid supervisors=0 workers=0
  pids=$(node --experimental-strip-types "$SCRIPT_DIR/devnet-node-process-control.mjs" \
    collect "$REPO_ROOT" "$DEVNET_DIR" "$1" 2>/dev/null) || return 1
  for pid in $pids; do
    case "$(ps -p "$pid" -o command= 2>/dev/null || true)" in
      *" daemon-supervisor"*) supervisors=$((supervisors + 1)) ;;
      *" daemon-worker"*|*" daemon-foreground-worker"*) workers=$((workers + 1)) ;;
    esac
  done
  echo "$supervisors $workers"
}

publish_asset() { # <asset name>; the answer goes to stdout
  api_call "$LOAD_NODE" POST "/api/knowledge-assets/$1/vm/publish" \
    "{\"contextGraphId\":\"$CG_ID\",\"options\":{\"clearAfter\":false}}"
}

confirmed_count() {
  local file count=0
  for file in "$TMP_OUT_DIR"/publish-*.json; do
    [ -f "$file" ] || continue
    [ "$(devnet_json_field "$(cat "$file")" '.status' 2>/dev/null)" = "confirmed" ] && count=$((count + 1))
  done
  echo "$count"
}

STAMP=$(date +%s)
CG_ID="devnet-test"  # already registered by devnet.sh
TARGET_LOG=$(node_log "$TARGET_NODE")
LOAD_LOG=$(node_log "$LOAD_NODE")
[ -f "$TARGET_LOG" ] || fail "target node log not found: $TARGET_LOG"
[ -f "$LOAD_LOG" ] || fail "load node log not found: $LOAD_LOG"

TMP_OUT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/rc11-shutdown.XXXXXX")
RESTART_OWED=0
PUBLISH_PIDS=()
cleanup() {
  local result=$? pid
  trap - EXIT
  for pid in ${PUBLISH_PIDS[@]+"${PUBLISH_PIDS[@]}"}; do kill "$pid" 2>/dev/null || true; done
  if [ "$RESTART_OWED" -eq 1 ]; then
    warn "restarting node $TARGET_NODE for the suites after this one"
    "$SCRIPT_DIR/devnet.sh" restart-node "$TARGET_NODE" >/dev/null 2>&1 || warn "node $TARGET_NODE did not restart"
  fi
  rm -rf "$TMP_OUT_DIR"
  exit "$result"
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Stage 0: the node that will be stopped, and proof that we can count it.
# ---------------------------------------------------------------------------

TARGET_PEER=$(devnet_json_field "$(api_call "$TARGET_NODE" GET /api/status)" '.peerId')
[ -n "$TARGET_PEER" ] || fail "node $TARGET_NODE does not report its peer id"
TARGET_SHORT="${TARGET_PEER: -8}"   # how the publisher's log names a peer
SUPERVISOR_PID=$(cat "$(node_dir "$TARGET_NODE")/devnet.pid" 2>/dev/null) || fail "node $TARGET_NODE has no devnet.pid"
WORKER_PID=$(cat "$(node_dir "$TARGET_NODE")/daemon.pid" 2>/dev/null) || fail "node $TARGET_NODE has no daemon.pid"
kill -0 "$WORKER_PID" 2>/dev/null || fail "worker pid $WORKER_PID is not running"
DAEMONS=$(node_daemons "$TARGET_NODE") || fail "cannot list the processes of node $TARGET_NODE"
[ "$DAEMONS" = "1 1" ] || fail "expected one supervisor and one worker of node $TARGET_NODE, found: $DAEMONS"
log "Target: core node $TARGET_NODE, peer …$TARGET_SHORT, worker pid=$WORKER_PID, supervisor pid=$SUPERVISOR_PID"

# ---------------------------------------------------------------------------
# Stage 1: publishes from the load node.
# ---------------------------------------------------------------------------

LOAD_BASE=$(line_count "$LOAD_LOG")
log "Launching $PIPELINES pipelines of $ASSETS_PER_PIPELINE publishes from node $LOAD_NODE..."
for i in $(seq 1 $PIPELINES); do
  (
    export DEVNET_PUBLISH_STATE_FILE="$TMP_OUT_DIR/state-$i.json"
    QUADS=$(CG_ID="$CG_ID" STAMP="$STAMP" PIPE="$i" COUNT="$ASSETS_PER_PIPELINE" node -e '
      const { CG_ID, STAMP, PIPE, COUNT } = process.env;
      console.log(JSON.stringify({ contextGraphId: CG_ID,
        quads: Array.from({ length: Number(COUNT) }, (_, j) => ({
          subject: `urn:rc11-shutdown/${STAMP}/pub${PIPE}/item${j}`,
          predicate: "http://schema.org/name", object: `"Pub${PIPE}Item${j}"`, graph: "" })) }));
    ')
    SHARED=$(devnet_create_shared_ka "$LOAD_NODE" "$QUADS" "rc11-shutdown-$i") || exit 1
    for name in $(devnet_json_field "$SHARED" '.names.join(" ")'); do
      publish_asset "$name" > "$TMP_OUT_DIR/answer-$name" 2>&1 || true
      mv "$TMP_OUT_DIR/answer-$name" "$TMP_OUT_DIR/publish-$name.json"
    done
  ) &
  PUBLISH_PIDS+=($!)
done

# "<signed> <being asked>": the acknowledgements of the target in node 5's log
# since the start, and 1 while a round is open that it has not answered yet.
ack_state() {
  tail -n "+$((LOAD_BASE + 1))" "$LOAD_LOG" | awk -v ack="Valid ACK from $TARGET_SHORT " '
    index($0, "[ACKCollector] Requesting ACKs from ") { open = 1; answered = 0 }
    index($0, "[ACKCollector] Collected ")            { open = 0 }
    index($0, ack)                                    { signed++; answered = 1 }
    END { print signed + 0, (open && !answered) ? 1 : 0 }'
}

log "Waiting until node $TARGET_NODE has signed and is being asked again (max 180s)..."
ACK_DEADLINE=$(( $(date +%s) + 180 ))
while :; do
  STATE=$(ack_state)
  case "$STATE" in "0 "*|*" 0") ;; *) break ;; esac
  [ "$(date +%s)" -lt "$ACK_DEADLINE" ] \
    || fail "no publish was waiting for node $TARGET_NODE within 180s (signed, being asked: $STATE), so there is nothing to interrupt"
  sleep 0.1
done

# ---------------------------------------------------------------------------
# Stage 2: SIGTERM the worker and time the shutdown.
# ---------------------------------------------------------------------------

TARGET_BASE=$(line_count "$TARGET_LOG")
RESTART_OWED=1
SHUTDOWN_START=$(now_ms)
kill -TERM "$WORKER_PID"
log "SIGTERM to worker pid=$WORKER_PID; signed so far: ${STATE% *}, one more acknowledgement being asked for"

WORKER_MS=""
while :; do
  ELAPSED_MS=$(( $(now_ms) - SHUTDOWN_START ))
  if [ -z "$WORKER_MS" ] && ! kill -0 "$WORKER_PID" 2>/dev/null; then WORKER_MS=$ELAPSED_MS; fi
  if [ -n "$WORKER_MS" ] && ! kill -0 "$SUPERVISOR_PID" 2>/dev/null && port_closed "$TARGET_NODE"; then break; fi
  if [ "$ELAPSED_MS" -gt 25000 ]; then
    port_closed "$TARGET_NODE" && PORT_STATE=closed || PORT_STATE=open
    kill -0 "$SUPERVISOR_PID" 2>/dev/null && SUPERVISOR_STATE=running || SUPERVISOR_STATE=gone
    [ -n "$WORKER_MS" ] && WORKER_STATE="gone after ${WORKER_MS}ms" || WORKER_STATE="still running"
    fail "25s after SIGTERM: worker ${WORKER_STATE}, supervisor $SUPERVISOR_STATE, API port $PORT_STATE"
  fi
  sleep 0.05
done
LOAD_GONE_BASE=$(line_count "$LOAD_LOG")
CONFIRMED_AT_STOP=$(confirmed_count)
log "✓ worker gone after ${WORKER_MS}ms, supervisor gone, API port closed ($CONFIRMED_AT_STOP/$TOTAL publishes confirmed by then)"
[ "$WORKER_MS" -le "$SHUTDOWN_LIMIT_MS" ] || fail "the worker needed ${WORKER_MS}ms (limit ${SHUTDOWN_LIMIT_MS}ms)"

TARGET_NEW=$(tail -n "+$((TARGET_BASE + 1))" "$TARGET_LOG")
ENDED=$(grep -F "[supervisor] worker $WORKER_PID ended with" <<<"$TARGET_NEW" | tail -1) || ENDED=""
case "$ENDED" in
  *"ended with exit code 0;"*) log "✓ $ENDED" ;;
  *) grep -F '[shutdown-timeout]' <<<"$TARGET_NEW" >&2 || true
     fail "the worker did not stop cleanly: ${ENDED:-no line about its end in the log}" ;;
esac

# ---------------------------------------------------------------------------
# Stage 3: the publishes go on without it.
# ---------------------------------------------------------------------------

log "Waiting for the publish pipelines..."
FAILED_PIPELINES=0
for pid in "${PUBLISH_PIDS[@]}"; do
  wait "$pid" || FAILED_PIPELINES=$((FAILED_PIPELINES + 1))
done
PUBLISH_PIDS=()
[ "$FAILED_PIPELINES" -eq 0 ] || fail "$FAILED_PIPELINES pipeline(s) could not create and share their assets"
CONFIRMED_WITHOUT=$(confirmed_count)
[ "$CONFIRMED_WITHOUT" -gt "$CONFIRMED_AT_STOP" ] \
  || fail "no publish was confirmed while node $TARGET_NODE was down, although three cores are a quorum"
# Acknowledgement rounds that began after the node was gone: how many got their
# quorum, and how many acknowledgements came from the node that is gone.
ROUNDS_WITHOUT=$(tail -n "+$((LOAD_GONE_BASE + 1))" "$LOAD_LOG" | awk -v ack="Valid ACK from $TARGET_SHORT " '
  index($0, "[ACKCollector] Requesting ACKs from ")      { begun = 1 }
  begun && index($0, "[ACKCollector] Collected ")        { quorum++ }
  begun && index($0, ack)                                { ghost++ }
  END { print quorum + 0, ghost + 0 }')
[ "${ROUNDS_WITHOUT#* }" = "0" ] \
  || fail "node $TARGET_NODE went on signing after its shutdown: ${ROUNDS_WITHOUT#* } acknowledgement(s)"
[ "${ROUNDS_WITHOUT% *}" -ge 1 ] || fail "no acknowledgement round that began without node $TARGET_NODE got its quorum"
ANSWERS=$(find "$TMP_OUT_DIR" -name 'publish-*.json' | wc -l | tr -d ' ')
[ "$ANSWERS" -eq "$TOTAL" ] || fail "expected $TOTAL publish answers, got $ANSWERS"
log "✓ $CONFIRMED_WITHOUT/$TOTAL confirmed, $((CONFIRMED_WITHOUT - CONFIRMED_AT_STOP)) of them while node $TARGET_NODE was down; ${ROUNDS_WITHOUT% *} quorums without it"

# ---------------------------------------------------------------------------
# Stage 4: one node comes back, and refused publishes can be repeated.
# ---------------------------------------------------------------------------

DAEMONS=$(node_daemons "$TARGET_NODE") || fail "cannot list the processes of node $TARGET_NODE"
[ "$DAEMONS" = "0 0" ] || fail "node $TARGET_NODE still has processes before its restart (supervisors, workers: $DAEMONS)"
port_closed "$TARGET_NODE" || fail "something answers on node $TARGET_NODE's API port before its restart"
log "Restarting node $TARGET_NODE..."
"$SCRIPT_DIR/devnet.sh" restart-node "$TARGET_NODE" 2>&1 | sed 's/^/[devnet]   /'
READY_DEADLINE=$(( $(date +%s) + 60 ))
until POST_RESTART_STATUS=$(api_call "$TARGET_NODE" GET /api/status 2>/dev/null) \
  && [ "$(devnet_json_field "$POST_RESTART_STATUS" '.peerId' 2>/dev/null)" = "$TARGET_PEER" ]; do
  [ "$(date +%s)" -lt "$READY_DEADLINE" ] || fail "node $TARGET_NODE did not answer within 60s after its restart"
  sleep 0.5
done
DAEMONS=$(node_daemons "$TARGET_NODE") || fail "cannot list the processes of node $TARGET_NODE"
[ "$DAEMONS" = "1 1" ] || fail "expected one supervisor and one worker of node $TARGET_NODE after its restart, found: $DAEMONS"
RESTART_OWED=0
CONN_PEERS=$(devnet_json_field "$POST_RESTART_STATUS" '.connectedPeers')
log "✓ node $TARGET_NODE is back, one supervisor and one worker (connectedPeers=$CONN_PEERS)"

REPEATED=0
for file in "$TMP_OUT_DIR"/publish-*.json; do
  ANSWER=$(cat "$file")
  STATUS=$(devnet_json_field "$ANSWER" '.status' 2>/dev/null) || fail "a publish got no usable answer: ${ANSWER:0:300}"
  [ "$STATUS" = "confirmed" ] && continue
  NAME=$(basename "$file" .json); NAME="${NAME#publish-}"
  log "  $NAME was refused: ${ANSWER:0:300}"
  for attempt in 1 2 3; do
    ANSWER=$(publish_asset "$NAME") || ANSWER='{}'
    STATUS=$(devnet_json_field "$ANSWER" '.status' 2>/dev/null) || STATUS=""
    [ "$STATUS" = "confirmed" ] && break
    sleep 10
  done
  [ "$STATUS" = "confirmed" ] || fail "$NAME was refused during the shutdown and cannot be published since: ${ANSWER:0:300}"
  REPEATED=$((REPEATED + 1))
done

log ""
log "================================================================"
log "  rc.11 shutdown-mid-publish: PASS"
log "================================================================"
log "  Core $TARGET_NODE stopped while it was asked for an acknowledgement: ${WORKER_MS}ms, exit code 0"
log "  Publishes from node $LOAD_NODE: $TOTAL confirmed, $REPEATED of them on a repeated request"
log "  After the restart: one supervisor, one worker, connectedPeers=$CONN_PEERS"
log "================================================================"
