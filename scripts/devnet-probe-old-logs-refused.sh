#!/usr/bin/env bash
#
# Probe: a node whose RPC endpoints refuse old logs, on a chain with many graphs.
#
# Public endpoints answer eth_getLogs only for blocks up to some age. Before a
# node registers a graph it looks the graph's name up on the chain. With more
# than 64 graphs there it once did that by reading the logs from the first block
# on, and it needed an answer from every endpoint. So the first publish into a
# new graph failed for good behind such endpoints, or with one of them down.
#
# The chain gets an asset, more than 64 graphs, and enough blocks to make both
# old. Then an extra edge node 7 starts, which sees the chain only through three
# endpoints that refuse logs older than WINDOW blocks
# (scripts/lib/devnet-short-log-rpc.mjs). It has to
#   1. start, and publish into a graph that is not on the chain yet;
#   2. show the old asset of another node, and one published now, in a graph
#      that is older than the logs it can get;
#   3. publish into another new graph while one endpoint is down;
#   4. refuse such a publish while two of three are down, as an error that says
#      "try again", without sending a transaction; and confirm the same publish
#      once they are back.
# A lookup that reads the logs again would be refused, and 1 and 3 would fail.
# Today's lookup asks for no logs, so the refusals that this script counts come
# from elsewhere: the node's chain index, which reads the history now and then.
# They show that the endpoints do refuse this node old logs. The script also
# fails when there are none, and when the publish of 1 did not look the names of
# the graphs up together, in one request per endpoint.
#
# Multicall3, which that one request goes through, is on the chain here as it is
# on the networks with public endpoints of this kind.
#
# For a network that nothing else uses afterwards: the graphs, Multicall3 and a
# chain clock about an hour ahead stay. By hand, on a network that other tests
# use too, it has to be the last one. Node 7 and the endpoints are removed.
# scripts/devnet-probe-multi-rpc-failover.sh covers dead endpoints by themselves.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
export HARDHAT_PORT="${HARDHAT_PORT:-8545}"
export API_PORT_BASE="${API_PORT_BASE:-9201}"
. "$REPO_ROOT/scripts/devnet-lib.sh"
. "$REPO_ROOT/scripts/devnet-publish-helpers.sh"

NEW_NODE=7
OLD_GRAPH="devnet-test"  # Made with the devnet; node 7 follows it from its start.
GRAPHS=70                # The lookup changes above 64.
# More than what a new node reads anyway to follow the chain (its last 500
# blocks, pages of 2,000), so that only history is refused.
WINDOW=3000
CONTROL_PORT="${RPC_PROBE_CONTROL_PORT:-18690}"
PORTS=("${RPC_PROBE_PORT_1:-18691}" "${RPC_PROBE_PORT_2:-18692}" "${RPC_PROBE_PORT_3:-18693}")
LOGS="$DEVNET_DIR/probe-logs/old-logs"
mkdir -p "$DEVNET_DIR/probe-logs"
STAMP="$(date +%s)"

PASS=0
FAIL=0
ADDED=0
RPC_PID=""
ok()   { PASS=$((PASS+1)); echo "  PASS: $*"; }
summary() { echo ""; echo "=== Probe summary: PASS=$PASS FAIL=$FAIL ==="; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL: $*"; summary; exit 1; }

cleanup_probe() {
  local rc=$?
  trap - EXIT
  [ "$ADDED" -eq 0 ] || remove_extra_node "$NEW_NODE" "$LOGS" || rc=1
  [ -z "$RPC_PID" ] || kill "$RPC_PID" 2>/dev/null
  exit "$rc"
}
trap cleanup_probe EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# endpoints <stats|down?0,1|up?0,1> -> what the endpoints were asked so far (JSON)
endpoints() { curl -fsS --max-time 10 "http://127.0.0.1:$CONTROL_PORT/$1"; }
# chain <method> <params as JSON> -> the chain's answer, past the endpoints
chain() {
  local body="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' --data "$body" "http://127.0.0.1:$HARDHAT_PORT"
}
# head_block -> the chain's block number
head_block() { local answer; answer="$(chain eth_blockNumber '[]')"; echo $(( $(field "$answer" result) )); }

# publish_new <node> <graph> <asset prefix> [--within <seconds>]: one new asset,
# confirmed on the chain. Sets NAME and TX.
publish_new() {
  local node="$1" graph="$2" out status; shift 2
  out="$(CONTEXT_GRAPH="$graph" node "$REPO_ROOT/scripts/lib/devnet-publish-one.mjs" "$node" "$@" 2>&1)"; status=$?
  printf '%s\n' "$out" | sed 's/^/  /'
  NAME="$(printf '%s\n' "$out" | sed -n 's/^published \([^ ]*\) through .*/\1/p')"
  TX="$(printf '%s\n' "$out" | sed -n 's/^published .*: \(0x[0-9a-fA-F]*\) to .*/\1/p')"
  [ "$status" -eq 0 ] && [ -n "$NAME" ] && [ -n "$TX" ]
}

# new_graph <label>: a public graph on node 7 alone, not on the chain. Sets GRAPH.
new_graph() {
  local name="old-logs-$1-$STAMP" body answer
  body="{\"id\":\"$name\",\"name\":\"$name\",\"accessPolicy\":0,\"publishPolicy\":1}"
  answer="$(api "$NEW_NODE" POST /api/context-graph/create "$body")"
  GRAPH="$(field "$(body_of "$answer")" created)"
  [ -n "$GRAPH" ] || fail "node $NEW_NODE did not create the graph $name: $answer"
}

# through_endpoints <transaction>: node 7 has no other way to the chain.
through_endpoints() {
  local sent; sent="$(field "$(endpoints stats)" sent)"
  case "$sent" in *"\"$1\""*) return 0 ;; esac
  fail "transaction $1 did not go through the endpoints, so node $NEW_NODE has another way to the chain; they passed on: $sent"
}

# wait_for_asset <asset> <what it is>: node 7 has it among the published assets.
wait_for_asset() {
  local body answer="" deadline=$(( $(date +%s) + 180 )) started
  started="$(date +%s)"
  body="{\"contextGraphId\":\"$OLD_GRAPH\",\"view\":\"verifiable-memory\",\"sparql\":\"SELECT ?name WHERE { <urn:devnet:$1> <http://schema.org/name> ?name }\"}"
  while :; do
    answer="$(api "$NEW_NODE" POST /api/query "$body")"
    if [ "$(code_of "$answer")" = 200 ]; then
      case "$(field "$(body_of "$answer")" result.bindings)" in
        *"$1"*) ok "node $NEW_NODE has $2 after $(( $(date +%s) - started ))s"; return ;;
      esac
    fi
    [ "$(date +%s)" -lt "$deadline" ] || fail "node $NEW_NODE does not have $2 ($1) after 180s; its last answer: $(printf '%s' "$answer" | tr '\n' ' ' | cut -c1-400)"
    sleep 3
  done
}

echo "=== Probe: endpoints that refuse old logs ==="
[ ! -d "$DEVNET_DIR/node$NEW_NODE" ] || fail "$DEVNET_DIR/node$NEW_NODE already exists"
for port in "$CONTROL_PORT" "${PORTS[@]}"; do
  ! listens "$port" || fail "port $port is taken"
done

echo ""
echo "--- 0. a chain with an old asset and many graphs ---"
publish_new 1 "$OLD_GRAPH" old-logs-before --within 60 || fail "node 1 cannot publish into $OLD_GRAPH"
OLD_ASSET="$NAME"
receipt="$(chain eth_getTransactionReceipt "[\"$TX\"]")"
old_block=$(( $(field "$receipt" result.blockNumber) ))
[ "$old_block" -gt 0 ] || fail "the chain gave no block for transaction $TX: $receipt"
started="$(date +%s)"
graphs="$(node "$REPO_ROOT/scripts/lib/devnet-many-graphs.mjs" "$DEVNET_DIR" "$GRAPHS" 2>&1)" || fail "the graphs could not be registered: $graphs"
[ "$graphs" -gt 64 ] || fail "the chain has $graphs graphs; this needs more than 64"
echo "  $graphs graphs on the chain after $(( $(date +%s) - started ))s"
started="$(date +%s)"
devnet_mine_blocks $((WINDOW + 200)) || fail "the blocks could not be mined"
head="$(head_block)"
[ $((head - old_block)) -gt "$WINDOW" ] || fail "the asset is in block $old_block and the head is $head: not older than $WINDOW blocks"
ok "$OLD_ASSET is $((head - old_block)) blocks old (mined in $(( $(date +%s) - started ))s), and the endpoints give logs of the last $WINDOW"

echo ""
echo "--- 1. a node starts, and publishes into a new graph ---"
node "$REPO_ROOT/scripts/lib/devnet-short-log-rpc.mjs" "$WINDOW" "$CONTROL_PORT" "${PORTS[@]}" > "$LOGS-endpoints.log" 2>&1 &
RPC_PID=$!
for _ in $(seq 1 40); do listens "$CONTROL_PORT" && break; sleep 0.5; done
endpoints stats >/dev/null || fail "the endpoints did not start (see $LOGS-endpoints.log)"

# The chain settings of node 1 with the three endpoints in place of its own, and
# from the first start on: the node never reaches the chain in another way.
overrides="$(node -e '
  const [file, ...urls] = process.argv.slice(1);
  const { chain } = JSON.parse(require("fs").readFileSync(file, "utf8"));
  console.log(JSON.stringify({ chain: { ...chain, rpcUrl: urls[0], rpcUrls: urls } }));
' "$DEVNET_DIR/node1/config.json" "${PORTS[@]/#/http://127.0.0.1:}")" || fail "node 1's chain settings could not be read"
ADDED=1
DEVNET_ADDNODE_CONFIG_OVERRIDES="$overrides" "$REPO_ROOT/scripts/devnet.sh" addnode "$NEW_NODE" edge > "$LOGS-addnode.log" 2>&1 \
  || fail "addnode $NEW_NODE failed (see $LOGS-addnode.log)"
node_up "$NEW_NODE" || fail "node $NEW_NODE did not start behind these endpoints (see $LOGS-addnode.log)"
ok "node $NEW_NODE started"

# A node that has just started may still be connecting to the Cores, so this
# publish may take several attempts. The next one may not.
before="$(field "$(endpoints stats)" nameLookups)"
new_graph first
publish_new "$NEW_NODE" "$GRAPH" old-logs-first --within 120 || fail "node $NEW_NODE cannot publish into a new graph behind these endpoints"
through_endpoints "$TX"
ok "node $NEW_NODE published into a graph that was not on the chain"
stats="$(endpoints stats)"
after="$(field "$stats" nameLookups)"
[ -n "$before" ] && [ "${after:-0}" -gt "$before" ] || fail "that publish did not look up the names of the graphs together (${before:-?} such requests before, ${after:-?} after): $stats"
ok "for that it looked up the names of the graphs together ($((after - before)) request(s))"

echo ""
echo "--- 2. assets of another node in a graph older than the logs ---"
wait_for_asset "$OLD_ASSET" "the old asset"
publish_new 1 "$OLD_GRAPH" old-logs-now --within 60 || fail "node 1 cannot publish into $OLD_GRAPH"
wait_for_asset "$NAME" "the new asset"

# None of the above asks for old logs as long as the names are looked up
# together. The chain index does, but only in some of its passes, and those are
# further apart while the chain is quiet: hence the long wait.
refused=0
deadline=$(( $(date +%s) + 300 ))
while :; do
  stats="$(endpoints stats)"
  refused="$(field "$stats" logsRefused)"
  [ "${refused:-0}" -eq 0 ] && [ "$(date +%s)" -lt "$deadline" ] || break
  sleep 2
done
[ "${refused:-0}" -gt 0 ] || fail "node $NEW_NODE asked for no logs older than $WINDOW blocks in 300s, so nothing shows that these endpoints refuse them: $stats"
ok "the endpoints refused node $NEW_NODE old logs $refused time(s) and served newer ones $(field "$stats" logsServed) time(s)"

echo ""
echo "--- 3. one endpoint is down ---"
new_graph second
endpoints 'down?0' >/dev/null || fail "the first endpoint could not be stopped"
! listens "${PORTS[0]}" || fail "the first endpoint still listens"
publish_new "$NEW_NODE" "$GRAPH" old-logs-second || fail "node $NEW_NODE cannot publish into a new graph while one of three endpoints is down"
through_endpoints "$TX"
ok "node $NEW_NODE published into another new graph while one of three endpoints was down"

echo ""
echo "--- 4. two of three endpoints are down ---"
new_graph third
asset="old-logs-third-$STAMP"
share_statement "$NEW_NODE" "$GRAPH" "$asset" "urn:devnet:$asset" "$asset" || fail "node $NEW_NODE could not share $asset"
endpoints 'down?1' >/dev/null || fail "the second endpoint could not be stopped"
! listens "${PORTS[1]}" || fail "the second endpoint still listens"
publish_body="{\"contextGraphId\":\"$GRAPH\"}"
before="$(field "$(endpoints stats)" sends)"
answer="$(api "$NEW_NODE" POST "/api/knowledge-assets/$asset/vm/publish" "$publish_body")"
after="$(field "$(endpoints stats)" sends)"
body="$(body_of "$answer")"
# Two answers say that nothing was sent and the same call can be repeated. Which
# one comes depends on the step of the publish that asks the chain first.
case "$(code_of "$answer") $(field "$body" code) $(field "$body" retryable)" in
  "503 RPC_ENDPOINT_MAJORITY_UNAVAILABLE "*|"503 CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE true") ;;
  *) fail "a first publish with one of three endpoints left must be refused with 503 and a code that says it can be repeated; got: $answer" ;;
esac
case "$(field "$body" error)" in
  *"1 of 3 backends responded, need 2"*) ;;
  *) fail "the refusal does not say that too few endpoints answered: $answer" ;;
esac
[ -n "$before" ] && [ "$after" = "$before" ] || fail "node $NEW_NODE sent a transaction although it refused the publish (${before:-?} before, ${after:-?} after)"
ok "the publish was refused and nothing was sent: $body"
silent="$(grep -o 'No answer from \[[^]]*\]' "$DEVNET_DIR/node$NEW_NODE/daemon.log" | grep ":${PORTS[0]}[],]" | grep ":${PORTS[1]}[],]" | tail -1)"
[ -n "$silent" ] || fail "no line in the log of node $NEW_NODE names both stopped endpoints (ports ${PORTS[0]} and ${PORTS[1]}): $(grep 'No answer from \[' "$DEVNET_DIR/node$NEW_NODE/daemon.log" | tail -1 | cut -c1-400)"
ok "the node's log names the stopped endpoints: $silent"

endpoints 'up?0,1' >/dev/null || fail "the endpoints could not be started again"
deadline=$(( $(date +%s) + 120 ))
while :; do
  answer="$(api "$NEW_NODE" POST "/api/knowledge-assets/$asset/vm/publish" "$publish_body")"
  [ "$(code_of "$answer")" = 503 ] && [ "$(date +%s)" -lt "$deadline" ] || break
  sleep 3
done
body="$(body_of "$answer")"
TX="$(field "$body" txHash)"
[ "$(code_of "$answer")" = 200 ] && [ "$(field "$body" status)" = confirmed ] && [ -n "$TX" ] \
  || fail "the same publish was not confirmed after the endpoints came back: $answer"
through_endpoints "$TX"
ok "the same publish was confirmed after the endpoints came back"

summary
