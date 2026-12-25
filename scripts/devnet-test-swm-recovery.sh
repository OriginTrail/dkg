#!/usr/bin/env bash
#
# A member that missed an update ends up with the new value alone, never with
# the old one beside it.
#
#   1. Node 1 shares a Knowledge Asset into the CG's shared memory with value "v1".
#   2. Node 2 subscribes and catches up — it now holds "v1".
#   3. Node 2 is stopped (so it misses the next update).
#   4. Node 1 replaces the same asset's content with "v2": it reopens the shared
#      version (pull-from), drops the seeded draft and writes a new one. A second
#      asset naming the same subject would add a value, not replace one.
#   5. Node 2 is restarted and read once a second. It may still answer "v1" at
#      first and must reach EXACTLY ["v2"]; {"v1","v2"} fails at once.
#   6. Node 2 calls POST /api/context-graph/recover-shared-memory pointing at
#      Node 1's peerId, and must still hold EXACTLY ["v2"].
#
# What step 5 proves and what it does not: the graph is registered and public, so
# the root of its shared memory travels with the author catalog. A restarted node
# asks its peers for the current catalog heads as soon as it has accepted the
# graph's authority, which is also when it starts to answer reads; turning off
# its sync on connect and its reconciler does not hold that back. Under these
# normal settings recover-shared-memory leaves the root of such a graph to the
# catalog and replaces named sub-graphs only. So "v2" comes with the catalog here,
# and this script can't show that the recovery call replaces a stale value; that
# is tested in packages/agent/test/swm-recovery.test.ts. The script prints which
# nodes sent their catalog heads to the member after its restart.
#
# Preconditions (run a devnet free of your other one — this resets
# localhost_contracts.json and binds HARDHAT_PORT, default 8545):
#   ./scripts/devnet.sh clean
#   ./scripts/devnet.sh start 2
#
# Uses only the daemon HTTP API.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
CONTEXT_GRAPH="${CONTEXT_GRAPH:-devnet-test}"
OWNER_NODE="${OWNER_NODE:-1}"
MEMBER_NODE="${MEMBER_NODE:-2}"
TMPDIR="${TMPDIR:-/tmp}"
# How long a read after a restart is asked again while the node says "not yet".
READ_RETRY_LIMIT_SECS=60
# How long the restarted member may go on answering the old value.
CATCH_UP_LIMIT_SECS=120

SCHEMA_NAME="http://schema.org/name"
# One subject and one asset per run, so an earlier run's asset can't add a value.
RUN_ID="$(date +%s)-$RANDOM"
ROOT="urn:swm:recovery-root:$RUN_ID"
KA="rec-$RUN_ID"

log()  { echo "[swm-rec] $*"; }
fail() { echo "[swm-rec] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[swm-rec] === $1 ==="; }

node_dir()   { echo "$DEVNET_DIR/node$1"; }
node_token() { grep -v '^#' "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '[:space:]'; }
node_port()  { echo $((API_PORT_BASE + $1 - 1)); }

require_node() {
  [ -d "$(node_dir "$1")" ] || fail "node $1 home missing; run ./scripts/devnet.sh start 2 first"
  [ -n "$(node_token "$1")" ] || fail "node $1 auth token missing"
}

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port token tmp code
  port=$(node_port "$node"); token=$(node_token "$node")
  tmp="$(mktemp "$TMPDIR/swm-rec-XXXXXX")"
  local -a args=(-sS --max-time 180 --connect-timeout 5 -o "$tmp" -w "%{http_code}" -X "$method"
    -H "Authorization: Bearer $token" -H "Content-Type: application/json")
  [ -n "$data" ] && args+=(--data "$data")
  code=$(curl "${args[@]}" "http://127.0.0.1:${port}${path}" || echo "000")
  cat "$tmp"; rm -f "$tmp"
  [[ "$code" =~ ^2 ]] && return 0
  echo "[swm-rec] HTTP $code on $method $path" >&2
  [ "$code" = "503" ] && return 75
  return 1
}

parse_json() { JQ_PATH="$2" node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const j=JSON.parse(d);const p=process.env.JQ_PATH.replace(/^\./,"").split(".");let v=j;for(const k of p)v=v?.[k];console.log(v==null?"":v)})' <<<"$1"; }

# api_call for a read of a node that has just started. Until it can tell whether
# the caller may read (its shared memory is still loading) it answers 503 with
# `retryable: true`: ask again, for at most READ_RETRY_LIMIT_SECS.
api_read_retrying() {
  local body status waited=0
  while true; do
    status=0
    body="$(api_call "$@")" || status=$?
    [ "$status" -eq 0 ] && { printf '%s\n' "$body"; return 0; }
    [ "$status" -eq 75 ] && [ "$(parse_json "$body" retryable 2>/dev/null)" = "true" ] \
      || fail "node $1 did not answer the read: $body"
    [ "$waited" -lt "$READ_RETRY_LIMIT_SECS" ] \
      || fail "node $1 still answers 503 $(parse_json "$body" code) after ${READ_RETRY_LIMIT_SECS} s"
    sleep 3
    waited=$((waited + 3))
  done
}

swm_values() {
  # DISTINCT object values for ROOT under the CG's _shared_memory graph on $1,
  # read with $2 (api_call unless given).
  local node="$1" reader="${2:-api_call}"
  local q body
  q=$(CG="$CONTEXT_GRAPH" R="$ROOT" P="$SCHEMA_NAME" node -e 'console.log(JSON.stringify({contextGraphId:process.env.CG,graphSuffix:"_shared_memory",sparql:`SELECT DISTINCT ?v WHERE { <${process.env.R}> <${process.env.P}> ?v }`}))')
  body="$("$reader" "$node" POST /api/query "$q")" || return 1
  printf '%s' "$body" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const j=JSON.parse(d);const b=j?.result?.bindings??j?.bindings??[];const vals=b.map(r=>String((r.v&&r.v.value)??r.v??"").replace(/^"|"$/g,"")).filter(Boolean).sort();console.log(JSON.stringify(vals))})'
}

wait_down() { local p; p=$(node_port "$1"); for _ in $(seq 1 60); do curl -sf --max-time 1 -o /dev/null "http://127.0.0.1:$p/api/status" 2>/dev/null || return 0; sleep 0.5; done; fail "node $1 still up"; }
wait_up()   { local p; p=$(node_port "$1"); for _ in $(seq 1 240); do curl -sf --max-time 1 -o /dev/null "http://127.0.0.1:$p/api/status" 2>/dev/null && return 0; sleep 0.5; done; fail "node $1 never came up"; }

# Read the restarted member until it holds exactly ["v2"]. Both values at once is
# the union this script is about, however short it lasts.
wait_for_replacement() {
  local node="$1" value last="" waited=0
  while true; do
    value="$(swm_values "$node" api_read_retrying)"
    [ "$value" = "$last" ] || log "member after ${waited} s of reads: $value"
    last="$value"
    case "$value" in
      '["v2"]') return 0 ;;
      '["v1"]'|'[]') ;;
      *) fail "expected [\"v2\"] in place of [\"v1\"], got $value" ;;
    esac
    [ "$waited" -lt "$CATCH_UP_LIMIT_SECS" ] \
      || fail "the member still answers $value ${CATCH_UP_LIMIT_SECS} s after its first answer"
    sleep 1
    waited=$((waited + 1))
  done
}

# The lines in which a node says it sent its catalog heads to peer $1, from time
# $2 on (local time, as in the logs). The member itself logs nothing when it applies one.
catalog_replays_to() {
  local dir
  for dir in "$DEVNET_DIR"/node*; do
    [ -f "$dir/daemon.log" ] || continue
    awk -v node="$(basename "$dir")" -v peer="${1: -8}" -v since="$2" \
      '/ Replayed [0-9]+ RFC-64 catalog head/ && $NF == peer && ($1 " " $2) >= since { print node ": " $0 }' "$dir/daemon.log"
  done
}

# Write ROOT's value into the asset's open draft, seal it and share it.
share_draft() {
  local node="$1" value="$2" payload
  payload=$(CG="$CONTEXT_GRAPH" R="$ROOT" P="$SCHEMA_NAME" V="$value" node -e 'console.log(JSON.stringify({contextGraphId:process.env.CG,quads:[{subject:process.env.R,predicate:process.env.P,object:JSON.stringify(process.env.V),graph:""}]}))')
  api_call "$node" POST "/api/knowledge-assets/${KA}/wm/write" "$payload" >/dev/null
  api_call "$node" POST "/api/knowledge-assets/${KA}/wm/finalize" "{\"contextGraphId\":\"$CONTEXT_GRAPH\"}" >/dev/null
  api_call "$node" POST "/api/knowledge-assets/${KA}/swm/share" "{\"contextGraphId\":\"$CONTEXT_GRAPH\"}" >/dev/null
}
create_draft() {
  api_call "$1" POST /api/knowledge-assets "{\"contextGraphId\":\"$CONTEXT_GRAPH\",\"name\":\"$KA\"}" >/dev/null
}
# Share the asset for the first time, then replace what it holds.
share_value() { create_draft "$1"; share_draft "$1" "$2"; }
replace_value() {
  local node="$1" value="$2"
  api_call "$node" POST "/api/knowledge-assets/${KA}/wm/pull-from" "{\"contextGraphId\":\"$CONTEXT_GRAPH\",\"layer\":\"swm\",\"onConflict\":\"replace\"}" >/dev/null
  api_call "$node" POST "/api/knowledge-assets/${KA}/wm/discard" "{\"contextGraphId\":\"$CONTEXT_GRAPH\"}" >/dev/null
  create_draft "$node"
  share_draft "$node" "$value"
}

require_node "$OWNER_NODE"; require_node "$MEMBER_NODE"
OWNER_PEER=$(parse_json "$(api_call "$OWNER_NODE" GET /api/agent/identity)" peerId)
MEMBER_PEER=$(parse_json "$(api_call "$MEMBER_NODE" GET /api/agent/identity)" peerId)
[ -n "$OWNER_PEER" ] && [ -n "$MEMBER_PEER" ] || fail "could not resolve the peerIds"
log "owner(node $OWNER_NODE) peerId=$OWNER_PEER  member=node $MEMBER_NODE  cg=$CONTEXT_GRAPH"

act "1. both nodes subscribe to the CG"
api_call "$OWNER_NODE"  POST /api/context-graph/subscribe "{\"contextGraphId\":\"$CONTEXT_GRAPH\",\"includeSharedMemory\":true}" >/dev/null
api_call "$MEMBER_NODE" POST /api/context-graph/subscribe "{\"contextGraphId\":\"$CONTEXT_GRAPH\",\"includeSharedMemory\":true}" >/dev/null
sleep 3

act "2. owner shares ROOT=v1; member catches up"
share_value "$OWNER_NODE" "v1"
sleep 5
[ "$(swm_values "$MEMBER_NODE")" = '["v1"]' ] || fail "member did not receive v1 (got $(swm_values "$MEMBER_NODE"))"
log "member holds v1 ✓"

act "3. stop member, owner replaces ROOT=v1 with v2"
"$REPO_ROOT/scripts/devnet.sh" stop-node "$MEMBER_NODE" || fail "could not stop node $MEMBER_NODE"
wait_down "$MEMBER_NODE"
replace_value "$OWNER_NODE" "v2"
sleep 3
[ "$(swm_values "$OWNER_NODE")" = '["v2"]' ] || fail "owner not at v2 (got $(swm_values "$OWNER_NODE"))"
log "owner at v2, member offline ✓"

act "4. restart member — it must reach EXACTLY [v2], never {v1,v2}"
RESTARTED_AT="$(date '+%Y-%m-%d %H:%M:%S')"
"$REPO_ROOT/scripts/devnet.sh" start-node "$MEMBER_NODE" || fail "could not start node $MEMBER_NODE"
wait_up "$MEMBER_NODE"
wait_for_replacement "$MEMBER_NODE"
sleep 2 # the sender logs it once the heads are out
REPLAYS="$(catalog_replays_to "$MEMBER_PEER" "$RESTARTED_AT")"
log "catalog heads sent to the member since its restart:"
echo "${REPLAYS:-  none logged, so v2 came some other way}"

act "5. member calls the recovery from the owner"
RECOVERY="$(api_call "$MEMBER_NODE" POST /api/context-graph/recover-shared-memory \
  "{\"contextGraphId\":\"$CONTEXT_GRAPH\",\"remotePeerId\":\"$OWNER_PEER\"}")" || fail "the recovery call failed: $RECOVERY"
log "recovery answered: $RECOVERY"
sleep 2

act "6. member still holds EXACTLY [v2]"
AFTER="$(swm_values "$MEMBER_NODE" api_read_retrying)"
log "member after recovery: $AFTER"
[ "$AFTER" = '["v2"]' ] || fail "expected [\"v2\"] after recovery, got $AFTER"
echo ""
log "PASS — the member that missed the update holds v2 alone, before and after the recovery call."
