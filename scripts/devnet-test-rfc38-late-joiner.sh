#!/usr/bin/env bash
#
# OT-RFC-38 — LATE-JOINER test.
#
# Exercises the realistic distributed pattern that downstream UX
# depends on: a new member can catch up the FULL history of a
# curated CG even when the curator is offline, as long as ANY
# other current member is reachable.
#
# Private SWM travels directly between authorized members. Cores do not
# retain curated ciphertext under the current strip policy; this suite
# checks member recovery and the zero-custody boundary together.
#
# Five scenarios. A, C, D and E run together; B runs alone, with the argument
# `member-from-member`, and has its own entry in devnet/suites.json:
#
#   SCENARIO A — member-from-curator catchup (baseline, curator online):
#     • Curator (N5) creates curated CG with [N5, N6] in allowlist.
#     • Curator writes 5 SWM triples.
#     • N6 (pre-existing member) catches up directly from N5.
#     • Asserts: N6 can query all 5. (It may have received them live;
#       D is where the catch-up has to bring them.)
#
#   SCENARIO B — member-from-member catchup (curator offline):
#     • Curator (N5) creates a SECOND curated CG with [N5, N6, N3]
#       in allowlist. (N3 is a core, used as a third member here.)
#     • N3 goes OFFLINE. Curator writes 7 SWM triples, N6 receives them.
#     • Curator goes OFFLINE, and only then N3 comes back.
#     • N3 (third member) calls catchup against N6 (second member), unless
#       its node has fetched the triples by itself already.
#       Asserts: N3 reads all 7, the curator did not run in between, and no
#       other core has them in its store — so they came from N6, and any
#       current member can serve any other member.
#     • If N3 lacks some, the failure also says whether N6 serves N3 when
#       asked through /api/context-graph/recover-shared-memory.
#     • Curator comes back online at the end.
#
#   SCENARIO C — outsider catchup, curator offline:
#     • Curator (N5) creates a THIRD curated CG with [N5, N3] in
#       allowlist. (N6 is NOT a member.)
#     • Curator writes 4 SWM triples; N3 holds them and stays up.
#     • Curator goes OFFLINE.
#     • N6 (non-member who somehow knows the CG id) tries to catch up
#       from whoever is there.
#     • Asserts: the CG is registered, so N6's own node refuses to ask
#       for its shared memory, and its log says so; N6 applies zero, and
#       none is in its store. A host-mode request still goes to the cores.
#       They serve nobody there, members included, so their answer shows
#       nothing about membership. That another node refuses by the member
#       list is what cross-cg and lu7's second scenario show.
#     • Curator comes back online.
#
#   SCENARIO D — private member reconnect under the current transport:
#     • Curator (N5) writes 1 triple while N6 is online, then 5 while
#       N6 is offline. A manual host-mode subscribe on cores cannot
#       override the private-ciphertext strip.
#     • With curator offline, N6 restarts and still has only 1 triple;
#       the cores hold zero private ciphertext for this graph.
#     • Once curator returns, N6 catches up all 6 triples from that
#       authorized member and verifies them through SPARQL.
#
#   SCENARIO E — chain/beacon auto-host cannot retain private data:
#     • Create a second registered private CG without a manual core
#       subscription, share a triple to its member, and confirm cores
#       have zero host-mode entries for that graph.
#
# Uses daemon HTTP APIs plus local devnet configs and multiaddrs.
# Re-runnable: every CG id is timestamp-suffixed.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-privacy-helpers.sh
source "$SCRIPT_DIR/devnet-privacy-helpers.sh"
# shellcheck source=devnet-curated-join-helpers.sh
source "$SCRIPT_DIR/devnet-curated-join-helpers.sh"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE=9201
CURATOR_NODE=5
MEMBER_NODE=6
THIRD_MEMBER_NODE=3
CORE_NODES=(1 2 3 4)
case "$*" in
  '') ONLY_B=0 ;;
  member-from-member) ONLY_B=1 ;;
  *) echo "usage: $0 [member-from-member]" >&2; exit 2 ;;
esac

log()  { echo "[lj] $*"; }
warn() { echo "[lj] WARN: $*" >&2; }
fail() { echo "[lj] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[lj] === $1 ==="; }

node_dir()    { echo "$DEVNET_DIR/node$1"; }
node_token()  { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_agent_token() {
  local node="$1"
  AGENT_KEYSTORE="$(node_dir "$node")/agent-keystore.json" node -e '
    const fs = require("fs");
    try {
      const records = Object.values(JSON.parse(fs.readFileSync(process.env.AGENT_KEYSTORE, "utf8")));
      const token = records.find((record) => typeof record?.authToken === "string")?.authToken ?? "";
      process.stdout.write(token);
    } catch {
      process.stdout.write("");
    }
  '
}
node_port()   { echo $((API_PORT_BASE + $1 - 1)); }
node_log()    { echo "$(node_dir "$1")/daemon.log"; }

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token="${DEVNET_API_TOKEN_OVERRIDE:-$(node_token "$node")}"
  local -a curl_args=(-sS --max-time 180 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$data" ] && curl_args+=(-d "$data")
  curl_args+=("http://127.0.0.1:${port}${path}")
  curl "${curl_args[@]}"
}

api_call_agent() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local token; token="$(node_agent_token "$node")"
  [ -n "$token" ] || token="$(node_token "$node")"
  DEVNET_API_TOKEN_OVERRIDE="$token" api_call "$node" "$method" "$path" "$data"
}

devnet_create_shared_ka_agent() {
  local node="$1" payload="$2" name_prefix="${3:-devnet-ka}" extra_fields="${4:-}"
  local token; token="$(node_agent_token "$node")"
  [ -n "$token" ] || token="$(node_token "$node")"
  DEVNET_API_TOKEN_OVERRIDE="$token" devnet_create_shared_ka "$node" "$payload" "$name_prefix" "$extra_fields"
}

parse_json() {
  printf '%s' "$1" | node -e "
    let d=''; process.stdin.on('data',c=>d+=c);
    process.stdin.on('end',()=>{
      try { const j=JSON.parse(d); const v=j$2; console.log(v == null ? '' : v); }
      catch (e) { process.exit(1); }
    })
  "
}

# Extract the bare numeric value from a SPARQL bindings response so
# `"5"^^<...XMLSchema#integer>` becomes `5`. Helps avoid leaking
# RDF literal type quoting into shell-side numeric comparisons.
sparql_count() {
  printf '%s' "$1" | node -e '
    let d=""; process.stdin.on("data",c=>d+=c);
    process.stdin.on("end",()=>{
      try {
        const j = JSON.parse(d);
        const b = (j && j.result && j.result.bindings && j.result.bindings[0]) || {};
        const raw = b.n || b.cnt || b.count || "";
        const m = String(raw).match(/^"?(-?\d+)"?/);
        console.log(m ? m[1] : "");
      } catch { console.log(""); }
    });
  '
}

wait_for_node_down() {
  local node="$1"
  local port; port=$(node_port "$node")
  for _ in $(seq 1 60); do
    if ! curl -s --max-time 1 -o /dev/null "http://127.0.0.1:${port}/api/agent/identity" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  fail "node $node did not stop within 30s"
}

wait_for_node_up() {
  local node="$1"
  local port; port=$(node_port "$node")
  # `/api/status` is one of the two unauthenticated routes the
  # daemon allowlists (see daemon/lifecycle.ts) — usable for a
  # liveness probe without re-reading the (rotated) auth token.
  # Daemon cold-start can take 30-60s under load (libp2p relay
  # rediscovery + chain catchup). Poll for up to 120s.
  for _ in $(seq 1 240); do
    if curl -s --max-time 1 -o /dev/null --fail "http://127.0.0.1:${port}/api/status" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  fail "node $node did not start within 120s"
}

kill_node() {
  local node="$1"
  # Stop the detached supervisor and its worker together. Killing daemon.pid
  # alone allows the supervisor to restart the worker during the write window.
  # Mark restoration before stopping: a failed stop can still have stopped part
  # of the process tree, and the EXIT trap must recover that node too.
  case "$node" in
    5) CURATOR_NEEDS_RESTART=1 ;;
    6) MEMBER_NEEDS_RESTART=1 ;;
    3) THIRD_NEEDS_RESTART=1 ;;
  esac
  if ! ( cd "$REPO_ROOT" && DEVNET_DIR="$DEVNET_DIR" ./scripts/devnet.sh stop-node "$node" >/dev/null 2>&1 ); then
    fail "could not stop node $node through its supervisor; outage was not established"
  fi
  wait_for_node_down "$node"
}

restart_node() {
  local node="$1"
  # Startup output can include local auth material. Report only the outcome.
  ( cd "$REPO_ROOT" && DEVNET_DIR="$DEVNET_DIR" ./scripts/devnet.sh restart-node "$node" >/dev/null 2>&1 )
  wait_for_node_up "$node"
  case "$node" in
    5) CURATOR_NEEDS_RESTART=0 ;;
    6) MEMBER_NEEDS_RESTART=0 ;;
    3) THIRD_NEEDS_RESTART=0 ;;
  esac
  log "✓ node $node restarted"
}

CURATOR_NEEDS_RESTART=0
MEMBER_NEEDS_RESTART=0
THIRD_NEEDS_RESTART=0
restore_offline_nodes_on_exit() {
  local status="$1"
  trap - EXIT INT TERM
  # In subshells: restart_node ends its shell when the node does not come up,
  # and the next node needs its restart all the same.
  if [ "$CURATOR_NEEDS_RESTART" = 1 ] && ! ( restart_node "$CURATOR_NODE" ); then
    warn "curator did not recover during cleanup"
    status=1
  fi
  if [ "$MEMBER_NEEDS_RESTART" = 1 ] && ! ( restart_node "$MEMBER_NODE" ); then
    warn "member did not recover during cleanup"
    status=1
  fi
  if [ "$THIRD_NEEDS_RESTART" = 1 ] && ! ( restart_node "$THIRD_MEMBER_NODE" ); then
    warn "third member did not recover during cleanup"
    status=1
  fi
  exit "$status"
}
trap 'restore_offline_nodes_on_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

republish_agent_profile() {
  local node="$1" label="${2:-node $1}"
  local resp ok
  resp=$(api_call "$node" POST /api/agent/publish-profile '{}')
  ok=$(parse_json "$resp" '.ok')
  if [ "$ok" != "true" ]; then
    fail "could not republish agent profile for $label: $resp"
  fi
  log "✓ republished current agent profile for $label"
}

connect_member_to() {
  devnet_connect_member_to_curator "$MEMBER_NODE" "$1" || fail "member could not connect to node $1: $DEVNET_CONNECT_ANSWER"
  log "✓ member connected to node $1"
}

# Poll `/api/connections` on $node until $targetPeer is in the
# connection list (direct OR relayed). The sender-key handshake send
# has a 20s deadline; if libp2p hasn't converged after a restart, the
# first SWM write fails with `send timeout: backoff aborted by
# overall deadline`. This polls for up to 90s so the test is not
# subject to libp2p re-dial timing.
wait_for_peer_link() {
  local node="$1" target_peer="$2"
  local label="node $node → $target_peer"
  for _ in $(seq 1 90); do
    local conn
    conn=$(api_call "$node" GET /api/connections 2>/dev/null | TARGET="$target_peer" node -e '
      let d=""; process.stdin.on("data",c=>d+=c);
      process.stdin.on("end",()=>{
        try {
          const j = JSON.parse(d);
          const list = Array.isArray(j.connections) ? j.connections : [];
          const found = list.some(c => c.peerId === process.env.TARGET);
          console.log(found ? "1" : "0");
        } catch { console.log("0"); }
      });
    ' 2>/dev/null || echo 0)
    if [ "$conn" = "1" ]; then
      log "  peer-link OK: $label"
      return 0
    fi
    sleep 1
  done
  fail "no peer link after 90s: $label"
}

# Create a registered curated CG at the curator and pre-create it on the other
# members: context graph, label, allowlist (JSON), members' nodes.
create_private_graph() {
  local cg="$1" label="$2" allowed="$3" node register answer
  shift 3
  for node in "$CURATOR_NODE" "$@"; do
    register=false; [ "$node" != "$CURATOR_NODE" ] || register=true
    answer=$(api_call_agent "$node" POST /api/context-graph/create "{ \"id\": \"$cg\", \"name\": \"lj-$label ${STAMP}\", \"accessPolicy\": 1, \"publishPolicy\": 0, \"allowedAgents\": $allowed, \"register\": $register }")
    if [ "$register" = false ]; then
      log "  node $node pre-created CG_$label"
      continue
    fi
    ON_CHAIN=$(parse_json "$answer" '.onChainId') || true
    [ -n "$ON_CHAIN" ] || fail "curator CG_$label create failed: $answer"
    log "  curator created+registered: onChainId=$ON_CHAIN"
  done
}

# The curator writes: context graph, label, index of the first triple, how many.
# Leaves the payload in WRITTEN_PAYLOAD.
write_private_triples() {
  local answer
  WRITTEN_PAYLOAD=$(CG_ID="$1" LABEL="$2" FIRST="$3" COUNT="$4" node -e '
    const { CG_ID, LABEL, FIRST, COUNT } = process.env;
    const quads = Array.from({ length: Number(COUNT) }, (_, i) => Number(FIRST) + i).map(i => ({
      subject: `urn:lj-${LABEL}:e${i}`, predicate: "http://schema.org/name",
      object: `"value-${LABEL}-${i}"`, graph: `did:dkg:context-graph:${CG_ID}`,
    }));
    console.log(JSON.stringify({ contextGraphId: CG_ID, quads }));
  ')
  answer=$(devnet_create_shared_ka_agent "$CURATOR_NODE" "$WRITTEN_PAYLOAD")
  [ "$(parse_json "$answer" '.triplesWritten')" = "$4" ] || fail "expected $4 triplesWritten to CG_$2 (response: $answer)"
  log "✓ curator wrote $4 triple(s) to CG_$2"
}

# How many of a graph's names a node has in its own shared memory.
query_count() {
  local node="$1" cg="$2" response
  response=$(api_call_agent "$node" POST /api/query "$(cat <<EOF
{ "contextGraphId": "$cg", "graphSuffix": "_shared_memory",
  "sparql": "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://schema.org/name> ?o }" }
EOF
)") || return 1
  sparql_count "$response"
}
query_member_count() { query_count "$MEMBER_NODE" "$1"; }

# Cores drop the encrypted content of private shares by default. "No other core
# has it" says something only while they do.
require_cores_strip_ciphertext() {
  local N
  for N in "${CORE_NODES[@]}"; do
    python3 - "$(node_dir "$N")/config.json" <<'PYCONFIG' || fail "core $N does not have private-ciphertext stripping enabled"
import json,sys
c=json.load(open(sys.argv[1]))
assert c.get('swmHostMode',{}).get('stripCiphertext') is not False
PYCONFIG
  done
}

CURATOR_AGENT=$(api_call "$CURATOR_NODE"      GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
CURATOR_PEER=$(api_call "$CURATOR_NODE"       GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')
MEMBER_AGENT=$(api_call "$MEMBER_NODE"        GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
MEMBER_PEER=$(api_call "$MEMBER_NODE"         GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')
THIRD_AGENT=$(api_call "$THIRD_MEMBER_NODE"   GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
THIRD_PEER=$(api_call "$THIRD_MEMBER_NODE"    GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')

log "Curator:      $CURATOR_AGENT (node $CURATOR_NODE, peer=$CURATOR_PEER)"
log "Member:       $MEMBER_AGENT  (node $MEMBER_NODE,  peer=$MEMBER_PEER)"
log "Third member: $THIRD_AGENT  (node $THIRD_MEMBER_NODE, core daemon used as member)"
republish_agent_profile "$CURATOR_NODE" "curator"
republish_agent_profile "$MEMBER_NODE" "member"
republish_agent_profile "$THIRD_MEMBER_NODE" "third member"
connect_member_to "$CURATOR_NODE"
sleep 5

STAMP=$(date +%s)

if [ "$ONLY_B" = 1 ]; then
  # ===========================================================================
  act "SCENARIO B: member-from-member catchup (curator offline)"
  # ===========================================================================
  CG_B="${CURATOR_AGENT}/lj-B-${STAMP}"
  log "Create curated CG: $CG_B (allowlist=[curator, member, third-member])"

  create_private_graph "$CG_B" B "[\"$CURATOR_AGENT\",\"$MEMBER_AGENT\",\"$THIRD_AGENT\"]" "$MEMBER_NODE" "$THIRD_MEMBER_NODE"
  sleep 3

  log "Stopping third member (node $THIRD_MEMBER_NODE) before anything is written..."
  kill_node "$THIRD_MEMBER_NODE"

  # The curator's handshake with the member burns its ~20s deadline on a stale
  # dial, so look at the link before the write.
  wait_for_peer_link "$CURATOR_NODE" "$MEMBER_PEER"
  write_private_triples "$CG_B" B 0 7
  # How the member got the data is incidental, but it needs all of it before the
  # curator goes down.
  rfc38_wait_quads "$MEMBER_NODE" "$CG_B" "$WRITTEN_PAYLOAD" member

  log "Killing curator (node $CURATOR_NODE), then starting the third member..."
  kill_node "$CURATOR_NODE"
  # A node that runs, however briefly, writes to its log.
  CURATOR_LOG_SIZE=$(wc -c < "$(node_log "$CURATOR_NODE")")
  restart_node "$THIRD_MEMBER_NODE"
  connect_member_to "$THIRD_MEMBER_NODE"
  wait_for_peer_link "$THIRD_MEMBER_NODE" "$MEMBER_PEER"
  # A node that has just started may not answer reads of the graph yet.
  for _ in $(seq 1 30); do
    N_B_PRE=$(query_count "$THIRD_MEMBER_NODE" "$CG_B") || true
    [ -z "$N_B_PRE" ] || break
    sleep 2
  done
  [ -n "$N_B_PRE" ] || fail "the third member did not answer a read of CG_B within 60 s of its start"
  log "third member has $N_B_PRE of the 7 triples before it asks for a catch-up"

  # The documented way to recover from a specific member while the curator is
  # offline is a catch-up with that member's peerId. A node that has fetched the
  # triples by itself does not need it.
  N_B="$N_B_PRE"; CATCHUP_B=""; INSERTED_B=none
  for attempt in 1 2 3; do
    [ "$N_B" != 7 ] || break
    [ "$attempt" = 1 ] || sleep 5
    log "Third-member ($THIRD_MEMBER_NODE) catchup against member ($MEMBER_NODE, peer=$MEMBER_PEER)..."
    CATCHUP_B=$(api_call_agent "$THIRD_MEMBER_NODE" POST /api/shared-memory/catchup "{ \"contextGraphId\": \"$CG_B\", \"peerId\": \"$MEMBER_PEER\" }")
    INSERTED_B=$(parse_json "$CATCHUP_B" '.totalInsertedTriples') || true
    [ -n "$INSERTED_B" ] || fail "third-member catchup returned no result: $CATCHUP_B"
    log "  catchup response (attempt $attempt/3): $CATCHUP_B"
    N_B=$(query_count "$THIRD_MEMBER_NODE" "$CG_B") || true
  done
  if [ "$N_B" != 7 ]; then
    # Whether the member would serve the third member is worth knowing here: this
    # route asks exactly the peer it is given. It takes the node's own token.
    RECOVERY_B=$(api_call "$THIRD_MEMBER_NODE" POST /api/context-graph/recover-shared-memory "{ \"contextGraphId\": \"$CG_B\", \"remotePeerId\": \"$MEMBER_PEER\" }") || true
    warn "  recover-shared-memory from the same member: $RECOVERY_B"
    fail "SCENARIO B: third member has ${N_B:-an unknown number} of 7 triples after its catch-up from the other member while the curator was offline (peersAttempted=$(parse_json "$CATCHUP_B" '.peersAttempted'), inserted=$INSERTED_B); asked through recover-shared-memory, the same member brought $(query_count "$THIRD_MEMBER_NODE" "$CG_B") of 7"
  fi
  # Where they came from: the curator did not run, and no other core has them.
  require_cores_strip_ciphertext
  if curl -s --max-time 1 -o /dev/null "http://127.0.0.1:$(node_port "$CURATOR_NODE")/api/status" \
    || [ "$(wc -c < "$(node_log "$CURATOR_NODE")")" -ne "$CURATOR_LOG_SIZE" ]; then
    fail "the curator ran while the third member got its triples, so they may be from it"
  fi
  for N in "${CORE_NODES[@]}"; do
    [ "$N" = "$THIRD_MEMBER_NODE" ] || rfc38_only_member_stores "$MEMBER_NODE" "$N" "value-B-0" "CG_B's first value"
  done
  log "✓ SCENARIO B: the third member has all 7 triples from the OTHER MEMBER, with the curator off throughout ($N_B_PRE before its catch-up, inserted by it: $INSERTED_B)"
  log "RFC-38 LATE-JOINER test, member-from-member: PASS"
  # The curator comes back with the restore at the exit.
  exit 0
fi

# ===========================================================================
act "SCENARIO A: member-from-curator catchup (baseline)"
# ===========================================================================
CG_A="${CURATOR_AGENT}/lj-A-${STAMP}"
log "Create curated CG: $CG_A (allowlist=[curator, member])"

create_private_graph "$CG_A" A "[\"$CURATOR_AGENT\",\"$MEMBER_AGENT\"]" "$MEMBER_NODE"

# Establish a current peer link before the sender-key handshake and identity
# probe. A node recently restarted by the preceding suite can still hold a
# failed probe in backoff even after its HTTP API has reopened.
sleep 3
wait_for_peer_link "$CURATOR_NODE" "$MEMBER_PEER"

write_private_triples "$CG_A" A 0 5

# Give live gossip a moment; the member may already have them.
sleep 3

log "Member catches up from curator (peerId=$CURATOR_PEER)..."
N_A=""
for attempt in $(seq 1 6); do
  CATCHUP_A=$(api_call_agent "$MEMBER_NODE" POST /api/shared-memory/catchup "$(cat <<EOF
{ "contextGraphId": "$CG_A", "peerId": "$CURATOR_PEER" }
EOF
)")
  INSERTED_A=$(parse_json "$CATCHUP_A" '.totalInsertedTriples')
  [ -n "$INSERTED_A" ] || fail "catchup result missing: $CATCHUP_A"
  N_A=$(query_member_count "$CG_A")
  [ "$N_A" = 5 ] && break
  log "  catch-up attempt $attempt/6 transferred $INSERTED_A; member has ${N_A:-unknown}/5"
  sleep 5
done
[ "$N_A" = "5" ] || fail "member's CG_A binding count was '$N_A', expected 5"
log "✓ SCENARIO A: member sees all 5 triples via SPARQL"

# ===========================================================================
act "SCENARIO C: outsider catchup with the curator offline"
# ===========================================================================
CG_C="${CURATOR_AGENT}/lj-C-${STAMP}"
log "Create curated CG: $CG_C (allowlist=[curator, third-member], member is OUTSIDER)"

create_private_graph "$CG_C" C "[\"$CURATOR_AGENT\",\"$THIRD_AGENT\"]" "$THIRD_MEMBER_NODE"
sleep 3
# The link has to come up again after the restarts, or the sender-key setup
# times out.
wait_for_peer_link "$CURATOR_NODE" "$THIRD_PEER"
write_private_triples "$CG_C" C 0 4
rfc38_wait_quads "$THIRD_MEMBER_NODE" "$CG_C" "$WRITTEN_PAYLOAD" "third member"

log "Killing curator; the third member stays up with the data..."
kill_node "$CURATOR_NODE"
log "✓ curator down"

# Node 6 is a member in the other scenarios and NOT in CG_C's allowlist. It
# creates the CG locally with an allowlist of its own. Its node knows by then
# that the CG is registered, so it reads the members on chain and refuses to ask
# for the shared memory. That refusal has to be in its log before the catch-up:
# "asked nobody" is also the answer of a node that could not tell. What is left
# is the host-mode request to the cores, which serve nobody.
rfc38_wait_registration "$MEMBER_NODE" "$ON_CHAIN"
MEMBER_LOG_MARK=$(rfc38_log_mark "$MEMBER_NODE")
api_call_agent "$MEMBER_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_C", "name": "lj-C late ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$MEMBER_AGENT"] }
EOF
)" >/dev/null || true
rfc38_log_wait "$MEMBER_NODE" "$MEMBER_LOG_MARK" "denied for \"$CG_C\": local node is not authorized" \
  || fail "the outsider's log does not say that its node is not authorized for CG_C, so asking nobody would not show a refusal"
log "✓ the outsider's own node refused: ${RFC38_LINE#*\] }"

log "Outsider (node $MEMBER_NODE) catchup against whoever is there..."
CATCHUP_C=$(api_call_agent "$MEMBER_NODE" POST /api/shared-memory/catchup "{ \"contextGraphId\": \"$CG_C\" }")
INSERTED_C=$(parse_json "$CATCHUP_C" '.totalInsertedTriples')
PEERS_ATTEMPTED_C=$(parse_json "$CATCHUP_C" '.peersAttempted')
HOST_PEERS_ATTEMPTED_C=$(printf '%s' "$CATCHUP_C" | node -e '
  let d = "";
  process.stdin.on("data", c => d += c);
  process.stdin.on("end", () => {
    try {
      const j = JSON.parse(d);
      const total = (j.hostCatchup?.perContextGraph ?? [])
        .reduce((sum, entry) => sum + (Array.isArray(entry.peers) ? entry.peers.length : 0), 0);
      console.log(total);
    } catch {
      console.log(0);
    }
  });
')
log "  catchup response: peersAttempted=$PEERS_ATTEMPTED_C hostPeersAttempted=$HOST_PEERS_ATTEMPTED_C insertedTriples=$INSERTED_C"

[ "$INSERTED_C" = "0" ] \
  || fail "outsider got '$INSERTED_C' triples of CG_C — a node that is no member must get none (response: $CATCHUP_C)"
[ "$PEERS_ATTEMPTED_C" = 0 ] \
  || fail "outsider asked '$PEERS_ATTEMPTED_C' peer(s) for the shared memory of a registered CG it is no member of — its own node should have refused (response: $CATCHUP_C)"
rfc38_log_wait "$MEMBER_NODE" "$MEMBER_LOG_MARK" "host-catchup denied by=$THIRD_PEER cg=$CG_C" \
  || fail "the outsider's log does not show that core $THIRD_MEMBER_NODE turned its host-mode request down, as cores do for everybody (host-mode peers asked: $HOST_PEERS_ATTEMPTED_C)"

log "Restarting curator..."
restart_node "$CURATOR_NODE"
connect_member_to "$CURATOR_NODE"
log "✓ curator back online"
rfc38_only_member_stores "$CURATOR_NODE" "$MEMBER_NODE" "value-C-0" "CG_C's first value"
log "✓ SCENARIO C: outsider got nothing: its own node refused to ask for the shared memory, and $HOST_PEERS_ATTEMPTED_C host-mode peer(s) gave 0 triples"

# Give the rejoined curator time to settle libp2p before the next
# scenario relies on it.
sleep 5

# ===========================================================================
act "SCENARIO D: private late joiner recovers from an authorized member"
# ===========================================================================
CG_D="${CURATOR_AGENT}/lj-D-${STAMP}"
log "Create curated CG: $CG_D (allowlist=[curator, member])"

require_cores_strip_ciphertext

host_entries_for_graph() {
  local node="$1" cg="$2" wire stats
  wire=$(cd "$REPO_ROOT/packages/agent" && CG_ID="$cg" node -e '
    const {keccak256,toUtf8Bytes}=require("ethers");
    process.stdout.write(keccak256(toUtf8Bytes(process.env.CG_ID)));
  ') || return 1
  stats=$(api_call "$node" GET /api/shared-memory/host-mode/stats) || return 1
  printf '%s' "$stats" | CG_ID="$cg" WIRE_ID="$wire" node -e '
    let input="";process.stdin.on("data",c=>input+=c);
    process.stdin.on("end",()=>{
      try {
        const data=JSON.parse(input), rows=data.perCg || {};
        if(data.enabled!==true) process.exit(1);
        const keys=new Set([process.env.CG_ID,process.env.WIRE_ID,process.env.WIRE_ID.toLowerCase()]);
        let count=0;
        for(const key of keys) count+=Number(rows[key]?.entries || 0);
        if(!Number.isSafeInteger(count) || count<0) process.exit(1);
        console.log(count);
      } catch { process.exit(1); }
    });
  '
}

assert_no_private_core_custody() {
  local cg="$1" node entries
  for node in "${CORE_NODES[@]}"; do
    entries=$(host_entries_for_graph "$node" "$cg") || fail "cannot read node $node host-mode stats"
    [ "$entries" = 0 ] || fail "node $node retained $entries private ciphertext envelopes for $cg"
    log "  node $node private host-mode entries for this graph: $entries"
  done
}

# A private share reaches the member through the curator's direct send or,
# when that send times out after 15 s (for example while the member is busy
# with recovery syncs after a restart), through the 30 s share watchdog's
# resend. Wait for two watchdog rounds, not less than one.
MEMBER_SHARE_WAIT_S=90

create_private_graph "$CG_D" D "[\"$CURATOR_AGENT\",\"$MEMBER_AGENT\"]" "$MEMBER_NODE"

# Exercise the operator hatch explicitly. A core may already know the topic
# by its chain event, but neither path may retain private ciphertext.
for N in "${CORE_NODES[@]}"; do
  SR=$(api_call "$N" POST /api/shared-memory/host-mode/subscribe "{\"contextGraphId\":\"$CG_D\"}")
  [ "$(parse_json "$SR" '.hostingEnabled')" = true ] || fail "core $N host-mode API unavailable: $SR"
done
sleep 5
wait_for_peer_link "$CURATOR_NODE" "$MEMBER_PEER"

write_private_triples "$CG_D" D 0 1
N_D_HANDSHAKE=""
for _ in $(seq 1 "$MEMBER_SHARE_WAIT_S"); do
  N_D_HANDSHAKE=$(query_member_count "$CG_D")
  [ "$N_D_HANDSHAKE" = 1 ] && break
  sleep 1
done
[ "$N_D_HANDSHAKE" = 1 ] || fail "member did not receive CG_D's first triple"
log "✓ member received the first private triple"

kill_node "$MEMBER_NODE"
write_private_triples "$CG_D" D 1 5
sleep 5
assert_no_private_core_custody "$CG_D"
log "✓ manually designated cores retained zero private ciphertext"

kill_node "$CURATOR_NODE"
restart_node "$MEMBER_NODE"
N_D_PRE=$(query_member_count "$CG_D")
[ "$N_D_PRE" = 1 ] || fail "member gained unexpected history during outage: count=$N_D_PRE; curator peer=$CURATOR_PEER; inspect serving-peer sync logs before attributing custody"
CATCHUP_D_OFFLINE=$(api_call_agent "$MEMBER_NODE" POST /api/shared-memory/catchup "{\"contextGraphId\":\"$CG_D\"}")
N_D_OFFLINE=$(query_member_count "$CG_D")
[ "$N_D_OFFLINE" = 1 ] || fail "member catch-up changed history while curator peer=$CURATOR_PEER was offline: count=$N_D_OFFLINE; inspect serving-peer sync logs before attributing custody"
log "✓ offline member remained at 1 triple with curator unavailable"

restart_node "$CURATOR_NODE"
connect_member_to "$CURATOR_NODE"
wait_for_peer_link "$CURATOR_NODE" "$MEMBER_PEER"
N_D_POST=""
for attempt in $(seq 1 6); do
  CATCHUP_D=$(api_call_agent "$MEMBER_NODE" POST /api/shared-memory/catchup "{\"contextGraphId\":\"$CG_D\"}")
  for _ in $(seq 1 10); do
    N_D_POST=$(query_member_count "$CG_D")
    [ "$N_D_POST" = 6 ] && break 2
    sleep 2
  done
  log "  curator catch-up retry $attempt/6; member has ${N_D_POST:-unknown}/6 triples"
done
[ "$N_D_POST" = 6 ] || fail "member did not recover all private history from curator: count=$N_D_POST"
log "✓ SCENARIO D: member recovered all 6 triples after authorized curator peer=$CURATOR_PEER returned"

# ===========================================================================
act "SCENARIO E: chain/beacon discovery retains no private ciphertext"
# ===========================================================================
CG_E="${CURATOR_AGENT}/lj-E-${STAMP}"
create_private_graph "$CG_E" E "[\"$CURATOR_AGENT\",\"$MEMBER_AGENT\"]" "$MEMBER_NODE"
sleep 8
wait_for_peer_link "$CURATOR_NODE" "$MEMBER_PEER"
write_private_triples "$CG_E" E 0 1
N_E_MEMBER=""
for _ in $(seq 1 "$MEMBER_SHARE_WAIT_S"); do
  N_E_MEMBER=$(query_member_count "$CG_E")
  [ "$N_E_MEMBER" = 1 ] && break
  sleep 1
done
[ "$N_E_MEMBER" = 1 ] || fail "CG_E member did not receive the share"
sleep 5
assert_no_private_core_custody "$CG_E"
log "✓ SCENARIO E: auto-discovery retained zero private ciphertext on cores"

log ""
log "================================================================"
log "  RFC-38 LATE-JOINER test: PASS"
log "================================================================"
log "  CG_A: curator-to-member catch-up, $N_A triples"
log "  CG_C: outsider's own node refused; zero triples (cores serve nobody)"
log "  CG_D: private member recovered $N_D_POST triples after curator returned"
log "  CG_E: chain/beacon auto-discovery retained zero private ciphertext"
log "================================================================"
