#!/usr/bin/env bash
# Run the SWM transport soak on two fresh, unregistered graphs at once: a public
# one, and a private one that node 6 joins with a request that node 5, the
# curator, approves. Registered graphs exercise RFC-64 catalog authority; this
# gate measures SWM fan-out without a late graph registration on an already
# loaded devnet. A cross-peer write/read preflight per graph proves the scoped
# view is actually receiving shares.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
SWM_CYCLES="${SOAK_SWM_CYCLES:-10}"
SWM_SETTLE="${SOAK_SWM_SETTLE_S:-300}"
RESULTS="${SWM_SOAK_RESULTS:-$DEVNET_DIR/swm-soak-gate-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$RESULTS"

api() {
  local node=$1 method=$2 path=$3 body=${4:-}
  local token
  token=$(awk '!/^[[:space:]]*(#|$)/ { gsub(/^[[:space:]]+|[[:space:]]+$/, ""); print; exit }' "$DEVNET_DIR/node${node}/auth.token")
  [ -n "$token" ] || { echo "Missing node${node} auth token" >&2; return 1; }
  # A refusal fails the call; with API_KEEP_BODY it is printed as well.
  local fail=--fail
  [ -z "${API_KEEP_BODY:-}" ] || fail=--fail-with-body
  local -a args=("$fail" -sS --max-time "${API_MAX_TIME:-240}" -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -z "$body" ] || args+=(-d "$body")
  curl "${args[@]}" "http://127.0.0.1:$((API_PORT_BASE + node - 1))$path"
}

agent_address() {
  api "$1" GET /api/agent/identity | python3 -c 'import json,sys; print(json.load(sys.stdin)["agentAddress"])'
}

# The two peers must hold a connection to each other before they share. A share
# goes to the peers its author reaches at that moment, and nothing sends it
# again to a peer that connects later. A node that an earlier suite restarted
# dials its bootstrap peers only, so node 6 dials node 5 here instead of
# relying on a connection that something else happened to open. It dials an
# address node 5 reports for itself: a node that was restarted a moment ago
# cannot resolve another edge node by its peer id yet.
PEER5_ADDRESS=$(api 5 GET /api/status | python3 -c '
import json,sys
direct=[a for a in json.load(sys.stdin).get("multiaddrs",[]) if "/p2p-circuit" not in a]
loopback=[a for a in direct if a.startswith("/ip4/127.0.0.1/")]
print((loopback or direct or [""])[0])')
[ -n "$PEER5_ADDRESS" ] || { echo "SWM soak peers are not connected: node5 reports no direct address" >&2; exit 1; }
connect_body=$(python3 -c 'import json,sys; print(json.dumps({"multiaddr":sys.argv[1]}))' "$PEER5_ADDRESS")
connected=false
for attempt in $(seq 1 6); do
  connect_response=$(API_MAX_TIME=30 api 6 POST /api/connect "$connect_body" 2>/dev/null) || connect_response=""
  if printf '%s' "$connect_response" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("connected") is True else 1)' 2>/dev/null; then
    connected=true; break
  fi
  sleep 5
done
[ "$connected" = true ] || { echo "SWM soak peers are not connected: node6 could not dial node5 at $PEER5_ADDRESS: $connect_response" >&2; exit 1; }

CURATOR=$(agent_address 5)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
PUBLIC_CG="${CURATOR}/swm-soak-${STAMP}"
PRIVATE_CG="${CURATOR}/swm-soak-private-${STAMP}"
COHORT_ID="devnet-swm-${STAMP}"
SUB_GRAPH_NAME=soak

stop() { echo "SWM soak: $*" >&2; exit 1; }
# json_get <json> <field>: a top-level field, empty when there is none.
json_get() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1], ""))' "$2" 2>/dev/null || true; }
# create_graph <node> <graph> <access policy>; create_subgraph <node> <graph>
create_graph() {
  local body response
  body=$(python3 -c '
import json,sys
print(json.dumps({"id":sys.argv[1],"name":"devnet SWM soak","accessPolicy":int(sys.argv[2]),
                  "publishPolicy":1,"register":False}))
' "$2" "$3")
  response=$(api "$1" POST /api/context-graph/create "$body") || true
  [ "$(json_get "$response" created)" = "$2" ] || stop "node$1 could not create $2: $response"
}
create_subgraph() {
  local body response
  body=$(python3 -c 'import json,sys; print(json.dumps({"contextGraphId":sys.argv[1],"subGraphName":sys.argv[2]}))' "$2" "$SUB_GRAPH_NAME")
  response=$(api "$1" POST /api/sub-graph/create "$body") || true
  [ "$(json_get "$response" created)" = "$SUB_GRAPH_NAME" ] || stop "node$1 could not create the sub-graph in $2: $response"
}

for node in 5 6; do
  create_graph "$node" "$PUBLIC_CG" 0
  create_subgraph "$node" "$PUBLIC_CG"
done

# The private graph: node 6 asks to join, node 5 approves, and node 6 has to
# learn the sub-graph from the graph itself before it can write into it.
create_graph 5 "$PRIVATE_CG" 1
create_subgraph 5 "$PRIVATE_CG"
PRIVATE_PATH="/api/context-graph/$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$PRIVATE_CG")"
PEER5_ID=$(json_get "$(api 5 GET /api/status)" peerId)
request=$(api 6 POST "$PRIVATE_PATH/sign-join" "{\"curatorPeerId\":\"$PEER5_ID\"}") || stop "node6 could not sign its request to join $PRIVATE_CG"
request=$(printf '%s' "$request" | python3 -c 'import json,sys; print(json.dumps({**json.load(sys.stdin), "curatorPeerId": sys.argv[1]}))' "$PEER5_ID")
response=$(api 6 POST "$PRIVATE_PATH/request-join" "$request") || true
[ "$(json_get "$response" ok)" = True ] || stop "node6's request to join $PRIVATE_CG was not delivered: $response"
response=$(api 5 POST "$PRIVATE_PATH/approve-join" "{\"agentAddress\":\"$(agent_address 6)\"}") || true
[ "$(json_get "$response" ok)" = True ] || stop "node5 could not approve node6 in $PRIVATE_CG: $response"
listed=false; response=""
for attempt in $(seq 1 30); do
  response=$(API_MAX_TIME=10 api 6 GET "/api/sub-graph/list?contextGraphId=${PRIVATE_PATH##*/}" 2>&1) || true
  case "$response" in *"\"name\":\"$SUB_GRAPH_NAME\""*) listed=true; break ;; esac
  sleep 5
done
[ "$listed" = true ] || stop "node6 did not learn the sub-graph of $PRIVATE_CG within 150s; seen last: ${response:0:300}"
printf 'graph=%s private=%s cohort=%s\n' "$PUBLIC_CG" "$PRIVATE_CG" "$COHORT_ID" | tee "$RESULTS/setup.txt"

# An empty successful query is not sufficient evidence of a usable view.
# Each peer shares one setup quad; both scoped views must observe both unique
# subjects before the measured soak starts.
for CG_ID in "$PUBLIC_CG" "$PRIVATE_CG"; do
  for node in 5 6; do
    # A node that joined a private graph a moment ago may still lack what it
    # needs to encrypt for the other members: its first share gets a few more
    # tries, each as an asset of its own, and the last refusal is printed.
    shared=false; preflight_response=""
    for attempt in $(seq 1 12); do
      preflight_body=$(python3 -c '
import json,sys
cg,sg,node,cohort,attempt=sys.argv[1:]
subject=f"urn:swm-soak-preflight:{cohort}:node{node}"
print(json.dumps({"contextGraphId":cg,"subGraphName":sg,
  "name":f"swm-soak-preflight-{cohort}-node{node}-{attempt}",
  "quads":[{"subject":subject,"predicate":"urn:swm-soak:sentBy",
            "object":f"\"node{node}\"","graph":""}],
  "finalize":True,"alsoShareSwm":True}))
' "$CG_ID" "$SUB_GRAPH_NAME" "$node" "$COHORT_ID" "$attempt")
      preflight_response=$(API_KEEP_BODY=1 api "$node" POST /api/knowledge-assets "$preflight_body" 2>&1) || true
      if printf '%s' "$preflight_response" | python3 -c '
import json,sys
d=json.load(sys.stdin)
sys.exit(0 if d.get("swmShared") or d.get("status")=="swm-shared" else 1)
' 2>/dev/null; then shared=true; break; fi
      echo "node${node} share into $CG_ID not taken yet (try ${attempt}): ${preflight_response:0:300}" | tee -a "$RESULTS/setup.txt"
      sleep 5
    done
    [ "$shared" = true ] || { echo "node${node} SWM preflight write failed: $preflight_response" >&2; exit 1; }
  done
  read_body=$(python3 -c 'import json,sys; print(json.dumps({"contextGraphId":sys.argv[1],"subGraphName":sys.argv[2],"view":"shared-working-memory","sparql":"SELECT DISTINCT ?s WHERE { ?s ?p ?o } LIMIT 100"}))' "$CG_ID" "$SUB_GRAPH_NAME")
  for node in 5 6; do
    ready=false
    for attempt in $(seq 1 30); do
      response=$(API_MAX_TIME=10 api "$node" POST /api/query "$read_body" 2>/dev/null) || response=""
      if printf '%s' "$response" | python3 -c '
import json,sys
try:
  rows=json.load(sys.stdin)["result"]["bindings"]
  found={row.get("s") for row in rows}
  expected={f"urn:swm-soak-preflight:{sys.argv[1]}:node5",f"urn:swm-soak-preflight:{sys.argv[1]}:node6"}
  sys.exit(0 if expected.issubset(found) else 1)
except (KeyError,TypeError,ValueError): sys.exit(1)
' "$COHORT_ID" 2>/dev/null; then ready=true; break; fi
      sleep 5
    done
    [ "$ready" = true ] || { echo "node${node} SWM cross-peer preflight failed for $CG_ID" >&2; exit 1; }
    echo "node${node} cross-peer scoped SWM read of $CG_ID ready after attempt ${attempt}" | tee -a "$RESULTS/setup.txt"
  done
done

env DKG_HOME="$DEVNET_DIR/node5" API="http://127.0.0.1:$((API_PORT_BASE + 4))" \
  SWM_CG_PUBLIC="$PUBLIC_CG" SWM_CG_CURATED="$PRIVATE_CG" SWM_SUBGRAPH_NAME="$SUB_GRAPH_NAME" SWM_TOTAL_CYCLES="$SWM_CYCLES" SWM_SETTLE_S="$SWM_SETTLE" SWM_INTERVAL_S=30 \
  SOAK_COHORT_ID="$COHORT_ID" SENDER_TAG=rc12-n5 PEERS_EXPECTED=rc12-n6 \
  "$REPO_ROOT/scripts/swm-soak-test.sh" > "$RESULTS/node5.log" 2>&1 &
pid5=$!
env DKG_HOME="$DEVNET_DIR/node6" API="http://127.0.0.1:$((API_PORT_BASE + 5))" \
  SWM_CG_PUBLIC="$PUBLIC_CG" SWM_CG_CURATED="$PRIVATE_CG" SWM_SUBGRAPH_NAME="$SUB_GRAPH_NAME" SWM_TOTAL_CYCLES="$SWM_CYCLES" SWM_SETTLE_S="$SWM_SETTLE" SWM_INTERVAL_S=30 \
  SOAK_COHORT_ID="$COHORT_ID" SENDER_TAG=rc12-n6 PEERS_EXPECTED=rc12-n5 \
  "$REPO_ROOT/scripts/swm-soak-test.sh" > "$RESULTS/node6.log" 2>&1 &
pid6=$!

rc5=0; wait "$pid5" || rc5=$?
rc6=0; wait "$pid6" || rc6=$?
tail -n 20 "$RESULTS/node5.log"
tail -n 20 "$RESULTS/node6.log"
printf 'node5=%s node6=%s\n' "$rc5" "$rc6" | tee "$RESULTS/verdict.txt"
[ "$rc5" -eq 0 ] && [ "$rc6" -eq 0 ]
