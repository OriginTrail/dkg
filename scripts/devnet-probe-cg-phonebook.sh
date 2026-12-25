#!/usr/bin/env bash
#
# Probe: the `agents` context graph as the network's phonebook.
#
# Every node publishes its own profile (peer id, last seen, and the addresses
# others can reach it at) into the `agents` graph when it starts, and pulls the
# profiles of the nodes it meets. A node that doesn't find a peer any other way
# looks it up there.
#
#   1. Every node reports its peer id, and every core an on-chain identity.
#   2. Every node finds the profile of every node, its own included, in its own
#      copy of the graph within PHONEBOOK_WAIT_SEC (default 180).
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
NUM_NODES="${NUM_NODES:-6}"
WAIT_SEC="${PHONEBOOK_WAIT_SEC:-180}"
AUTH_TOKEN=$(grep -v '^#' "$DEVNET_DIR/node1/auth.token" 2>/dev/null | head -1 || echo "")
AUTH_HEADER="Authorization: Bearer $AUTH_TOKEN"

PASS=0
FAIL=0
FAILURES=()

ok()   { PASS=$((PASS+1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL+1)); FAILURES+=("$*"); echo "  FAIL: $*"; }

echo "=== Probe: agents graph as a phonebook ==="

echo ""
echo "--- 1. every node reports its peer id, every core its identity ---"
PEERS=()
for n in $(seq 1 "$NUM_NODES"); do
  api_port=$((API_PORT_BASE + n - 1))
  ident=$(curl -sf -H "$AUTH_HEADER" "http://127.0.0.1:$api_port/api/identity" 2>/dev/null || echo '{}')
  status=$(curl -sf -H "$AUTH_HEADER" "http://127.0.0.1:$api_port/api/status" 2>/dev/null || echo '{}')
  hasid=$(echo "$ident" | python3 -c "import sys,json;d=json.load(sys.stdin);print(1 if d.get('hasIdentity') else 0)" 2>/dev/null || echo 0)
  peer=$(echo "$status" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('peerId',''))" 2>/dev/null || echo '')
  if [ "$hasid" = "1" ] && [ -n "$peer" ]; then
    ok "node $n: /api/identity hasIdentity=true peerId=${peer:0:16}..."
  elif [ -n "$peer" ]; then
    # Edge nodes don't create on-chain identities — that's by design.
    role=$(echo "$status" | python3 -c "import sys,json;print(json.load(sys.stdin).get('nodeRole','?'))" 2>/dev/null || echo '?')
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
echo "--- 2. every node finds every node's profile ---"
missing=()
for n in $(seq 1 "$NUM_NODES"); do
  for m in $(seq 1 "$NUM_NODES"); do
    [ -z "${PEERS[m]}" ] || missing+=("$n:$m")
  done
done
pairs=${#missing[@]}
deadline=$(( $(date +%s) + WAIT_SEC ))
while [ "${#missing[@]}" -gt 0 ]; do
  still=()
  for pair in "${missing[@]}"; do
    count=$(devnet_query_api_settling "http://127.0.0.1:$((API_PORT_BASE + ${pair%:*} - 1))" "$AUTH_TOKEN" \
      "SELECT (COUNT(DISTINCT ?agent) AS ?n) WHERE { ?agent <https://dkg.network/ontology#peerId> \"${PEERS[${pair#*:}]}\" ; <https://dkg.network/ontology#lastSeen> ?seen }" \
      n count '{"contextGraphId":"agents"}')
    case $? in
      0) devnet_count_at_least "$count" 1 || still+=("$pair") ;;
      3) still+=("$pair") ;; # The node can't answer for the graph yet.
      *) devnet_observation_abort ;;
    esac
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
echo "=== Probe summary: PASS=$PASS FAIL=$FAIL ==="
if [ "$FAIL" -gt 0 ]; then
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
exit 0
