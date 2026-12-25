#!/usr/bin/env bash
#
# Probe: the `agents` context graph as the network's phonebook.
#
# Every node publishes its own profile (peer id, last seen, and the addresses
# others can reach it at) into the `agents` graph when it starts. A node that
# doesn't find a peer any other way looks it up there. Cores keep the whole
# phonebook. An Edge doesn't (resolveAutomaticSystemContextGraphSync); it fetches
# it from a Core when it needs an agent it doesn't know.
#
#   1. Every node reports its peer id, and every Core an on-chain identity.
#   2. Every Core finds the profile of every node, the Edges included, in its own
#      copy of the graph within PHONEBOOK_WAIT_SEC (default 180), and every Edge
#      finds its own.
#   3. An Edge subscribes to a public graph that the first Core has just
#      registered. For that it has to know the owner's node, so within the same
#      limit it must have the owner's profile, and its log must show the fetch.
#      On a network in use an Edge may have the profile already. Then nothing is
#      fetched, and the probe says NOT RUN for that Edge.
#
# Whether the nodes go on publishing is not checked: they do so every 20 minutes,
# but a profile that differs in its date only is stored once in six hours
# (packages/agent/src/agent-profile-updates.ts), so on a network in use an old
# date says nothing, and a profile found here may be an old one.
# Addresses are not checked: a node leaves private ones out of its profile, and
# a devnet on one machine has no others (packages/agent/src/profile.ts).

set -u

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
source "$REPO_ROOT/scripts/devnet-observation-helpers.sh"
source "$REPO_ROOT/scripts/devnet-lib.sh"
NUM_NODES="${NUM_NODES:-6}"
WAIT_SEC="${PHONEBOOK_WAIT_SEC:-180}"
AUTH_TOKEN=$(grep -v '^#' "$DEVNET_DIR/node1/auth.token" 2>/dev/null | head -1 || echo "")
AUTH_HEADER="Authorization: Bearer $AUTH_TOKEN"

PASS=0
FAIL=0
FAILURES=()

ok()   { PASS=$((PASS+1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL+1)); FAILURES+=("$*"); echo "  FAIL: $*"; }

# has_profile <node> <of node>: is that profile in the node's copy? 0 = yes, 1 = no,
# 3 = the node can't say yet.
has_profile() {
  local count
  count=$(devnet_query_api_settling "http://127.0.0.1:$(node_port "$1")" "$AUTH_TOKEN" \
    "SELECT (COUNT(DISTINCT ?agent) AS ?n) WHERE { ?agent <https://dkg.network/ontology#peerId> \"${PEERS[$2]}\" ; <https://dkg.network/ontology#lastSeen> ?seen }" \
    n count '{"contextGraphId":"agents"}')
  case $? in
    0) devnet_count_at_least "$count" 1 ;;
    3) return 3 ;;
    *) devnet_observation_abort ;;
  esac
}
# fetches <node>: the lines of its log about a finished phonebook fetch.
fetches() { cat "$DEVNET_DIR/node$1"/daemon.log.[0-9] "$DEVNET_DIR/node$1/daemon.log" 2>/dev/null | grep 'On-demand agents phonebook fetch: '; }

echo "=== Probe: agents graph as a phonebook ==="

echo ""
echo "--- 1. every node reports its peer id, every core its identity ---"
PEERS=()
CORES=()
EDGES=()
for n in $(seq 1 "$NUM_NODES"); do
  api_port=$((API_PORT_BASE + n - 1))
  ident=$(curl -sf -H "$AUTH_HEADER" "http://127.0.0.1:$api_port/api/identity" 2>/dev/null || echo '{}')
  status=$(curl -sf -H "$AUTH_HEADER" "http://127.0.0.1:$api_port/api/status" 2>/dev/null || echo '{}')
  hasid=$(echo "$ident" | python3 -c "import sys,json;d=json.load(sys.stdin);print(1 if d.get('hasIdentity') else 0)" 2>/dev/null || echo 0)
  peer=$(echo "$status" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('peerId',''))" 2>/dev/null || echo '')
  role=$(field "$status" nodeRole)
  case "$role" in core) CORES+=("$n") ;; edge) EDGES+=("$n") ;; esac
  if [ "$hasid" = "1" ] && [ -n "$peer" ]; then
    ok "node $n: /api/identity hasIdentity=true peerId=${peer:0:16}..."
  elif [ -n "$peer" ]; then
    # Edge nodes don't create on-chain identities — that's by design.
    if [ "$role" = "edge" ]; then
      ok "node $n: peerId=${peer:0:16}... (edge, no on-chain identity by design)"
    else
      fail "node $n: core node has peerId=${peer:0:16}... but no on-chain identity"
    fi
  else
    fail "node $n: no /api/identity or /api/status response"
  fi
  PEERS[n]="$peer"
done

echo ""
echo "--- 2. every Core finds every node's profile, every Edge its own ---"
missing=()
for n in ${CORES[@]+"${CORES[@]}"}; do
  for m in $(seq 1 "$NUM_NODES"); do
    [ -z "${PEERS[m]}" ] || missing+=("$n:$m")
  done
done
for n in ${EDGES[@]+"${EDGES[@]}"}; do
  [ -z "${PEERS[n]}" ] || missing+=("$n:$n")
done
pairs=${#missing[@]}
deadline=$(( $(date +%s) + WAIT_SEC ))
while [ "${#missing[@]}" -gt 0 ]; do
  still=()
  for pair in "${missing[@]}"; do
    has_profile "${pair%:*}" "${pair#*:}" || still+=("$pair")
  done
  missing=(${still[@]+"${still[@]}"})
  [ "${#missing[@]}" -gt 0 ] && [ "$(date +%s)" -lt "$deadline" ] || break
  sleep 5
done
if [ "$pairs" -eq 0 ]; then
  fail "no node reported a peer id, so there is no profile to look for"
elif [ "${#missing[@]}" -eq 0 ]; then
  ok "all $pairs lookups found the profile"
else
  for pair in "${missing[@]}"; do
    fail "node ${pair%:*} has no profile of node ${pair#*:} after ${WAIT_SEC}s"
  done
fi

echo ""
echo "--- 3. an Edge fetches the phonebook when it needs it ---"
OWNER="${CORES[0]:-}"
lacking=()
for n in ${EDGES[@]+"${EDGES[@]}"}; do
  if [ -z "$OWNER" ]; then break; fi
  deadline=$(( $(date +%s) + WAIT_SEC ))
  while has_profile "$n" "$OWNER"; state=$?; [ "$state" -eq 3 ] && [ "$(date +%s)" -lt "$deadline" ]; do sleep 2; done
  if [ "$state" -eq 3 ]; then
    fail "node $n could not say within ${WAIT_SEC}s whether it has the profile of node $OWNER"
  elif [ "$state" -eq 0 ]; then
    echo "  NOT RUN: node $n already has the profile of node $OWNER from before, so it has nothing to fetch"
  else
    lacking+=("$n")
  fi
done
if [ -z "$OWNER" ] || [ "${#EDGES[@]}" -eq 0 ]; then
  fail "this needs a Core and an Edge; there are ${#CORES[@]} Cores and ${#EDGES[@]} Edges"
elif [ "${#lacking[@]}" -gt 0 ]; then
  owner_agent=$(field "$(body_of "$(api "$OWNER" GET /api/agent/identity)")" agentAddress)
  graph="$owner_agent/phonebook-probe-$(date +%s)"
  body="{\"id\":\"$graph\",\"name\":\"Phonebook probe\",\"accessPolicy\":0,\"publishPolicy\":1,\"register\":true}"
  created=$(body_of "$(api "$OWNER" POST /api/context-graph/create "$body")")
  if [ -z "$(field "$created" onChainId)" ]; then
    fail "node $OWNER could not register a public graph: $created"
    lacking=()
  fi
fi
for n in ${lacking[@]+"${lacking[@]}"}; do
  before=$(fetches "$n" | wc -l)
  found=no fetched="" answer=""
  body="{\"contextGraphId\":\"$graph\"}"
  deadline=$(( $(date +%s) + WAIT_SEC ))
  asked=0
  while :; do
    # The node may refuse, or not check yet, while it reads the new graph from
    # the chain. Then a client subscribes again.
    if [ $(( $(date +%s) - asked )) -ge 15 ]; then
      answer=$(api "$n" POST /api/context-graph/subscribe "$body")
      asked=$(date +%s)
    fi
    if has_profile "$n" "$OWNER"; then found=yes; else found=no; fi
    [ "$(fetches "$n" | wc -l)" -le "$before" ] || fetched=$(fetches "$n" | tail -1 | sed 's/.* peers=/peers=/')
    if [ "$found" = yes ] && [ -n "$fetched" ]; then break; fi
    [ "$(date +%s)" -lt "$deadline" ] || break
    sleep 2
  done
  if [ "$found" = yes ] && [ -n "$fetched" ]; then
    ok "node $n did not have the profile of node $OWNER, fetched the phonebook for a graph of that node, and has it now ($fetched)"
  else
    fail "node $n subscribed to a graph of node $OWNER; after ${WAIT_SEC}s: profile of node $OWNER there: $found, fetch in its log: ${fetched:-none}, last answer to the subscribe: $(printf '%s' "$answer" | tr '\n' ' ' | cut -c1-300)"
  fi
done

echo ""
echo "=== Probe summary: PASS=$PASS FAIL=$FAIL ==="
if [ "$FAIL" -gt 0 ]; then
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
exit 0
