#!/usr/bin/env bash
# Bash 3.2. Caller supplies ok/fail/warn reporting functions. RC fail records a
# failure and continues; invite fail exits 1. Invalid evidence explicitly aborts
# either legacy suite with exit 1 rather than becoming an empty observation.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/devnet-observation-helpers.sh"

rc_private_peer_privacy() {
  local api="$1" token="$2" subject="$3" context="$4" port="$5" count
  count=$(devnet_query_api "$api" "$token" "SELECT ?o WHERE { <$subject> <http://schema.org/email> ?o }" o rows "{\"contextGraphId\":\"$context\"}") || devnet_observation_abort
  if [ "$count" = 0 ]; then ok "Node $port: no private triple leak"
  else fail "Node $port: private triple leaked! ($count bindings)"; fi
}

rc_publisher_privacy() {
  local api="$1" token="$2" subject="$3" context="$4" count
  count=$(devnet_query_api "$api" "$token" "SELECT ?o WHERE { <$subject> <http://schema.org/email> ?o }" o rows "{\"contextGraphId\":\"$context\"}") || devnet_observation_abort
  if [ "$count" = 0 ]; then ok "Publisher (node 9201) public view does NOT leak private email — privacy boundary intact"
  else fail "Publisher (node 9201) public view leaked private email ($count bindings)"; fi
}

rc_wm_privacy() {
  local api="$1" token="$2" subject="$3" context="$4" count
  count=$(devnet_query_api "$api" "$token" "SELECT ?name WHERE { <$subject> <http://schema.org/name> ?name }" name rows "{\"contextGraphId\":\"$context\"}") || devnet_observation_abort
  if [ "$count" = 0 ]; then ok "WM data correctly isolated — not visible on node 2"
  else fail "WM data leaked to node 2 ($count bindings)"; fi
}

# Preserve RC's public advisory behavior: valid visible rows warn and continue.
rc_subgraph_root_isolation() {
  local api="$1" token="$2" subject="$3" context="$4" count
  count=$(devnet_query_api "$api" "$token" "SELECT ?name WHERE { <$subject> <http://schema.org/name> ?name }" name rows "{\"contextGraphId\":\"$context\"}") || devnet_observation_abort
  if [ "$count" = 0 ]; then ok "Sub-graph data correctly isolated from root graph"
  else warn "Sub-graph data found in root graph ($count bindings) — may be expected depending on query behavior"; fi
}

invite_outsider_privacy() {
  local api="$1" token="$2" subject="$3" context="$4" count
  count=$(devnet_query_api "$api" "$token" "SELECT ?o WHERE { <$subject> <http://schema.org/name> ?o }" o rows "{\"contextGraphId\":\"$context\",\"graphSuffix\":\"_shared_memory\"}") || devnet_observation_abort
  if [ "$count" = 0 ]; then ok "N3's public query cannot read private SWM"
  else fail "outsider N3 read private SWM"; fi
}

# RFC-38 suites (lu7, e2e, cross-cg). Caller supplies node_port, node_token,
# log, warn and a fail that exits 1. An answer that is no evidence fails the
# suite with its HTTP status; the message never carries the body.

# A catch-up that must be denied: node, context graph, curator peer, who asks.
# No field of the answer shows whether the curator refused the sync. The route
# answers HTTP 200 and counts what was stored, so only a numeric
# totalInsertedTriples of 0 shows that nothing came.
# The count is also 0 when the asking node refused by itself or could not reach
# the curator: whether the curator denied it is only in the curator's log. The
# answer is logged, as it carries counts and peer errors; a read's answer is not.
rfc38_outsider_catchup() {
  local node="$1" context="$2" peer="$3" who="$4" frame http total
  # The route takes up to 110 s for a peer, longer under gossip load.
  local DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-240}"
  frame=$(devnet_capture -X POST -H "Authorization: Bearer $(node_token "$node")" -H 'Content-Type: application/json' \
    --data "{\"contextGraphId\":\"$context\",\"peerId\":\"$peer\"}" \
    "http://127.0.0.1:$(node_port "$node")/api/shared-memory/catchup") || true
  http=$(printf '%s\n' "$frame" | sed -n 2p)
  log "$who catchup response (HTTP ${http:-none}): $(printf '%s\n' "$frame" | tail -n +3)"
  total=$(printf '%s' "$frame" | node -e '
    const [exit, http, ...body] = require("node:fs").readFileSync(0, "utf8").split("\n");
    let answer;
    try { answer = JSON.parse(body.join("\n")); } catch { /* no answer */ }
    const total = answer?.totalInsertedTriples;
    if (exit !== "0" || http !== "200" || answer?.error !== undefined || !Number.isInteger(total) || total < 0) process.exit(2);
    console.log(total);
  ') || fail "$who catchup proves no denial (HTTP ${http:-none}): the answer has no valid totalInsertedTriples"
  [ "$total" = 0 ] || fail "$who got $total triples of $context — expected 0 (curator should have denied)"
  log "✓ $who catchup inserted 0 triples"
}

# Whether the captured answer on stdin is a 503 that the node marks as retryable:
# read authority unavailable, or a store that is busy or too slow.
_rfc38_retryable_503() {
  node -e '
    const [exit, http, ...body] = require("node:fs").readFileSync(0, "utf8").split("\n");
    let answer;
    try { answer = JSON.parse(body.join("\n")); } catch { /* no answer */ }
    process.exit(exit === "0" && http === "503" && answer?.retryable === true ? 0 : 1);
  '
}

# One shared-memory read: node, context graph, SPARQL, a binding every row has.
# Leaves the validated rows in RFC38_ROWS (JSON) and their number in
# RFC38_ROW_COUNT. A retryable 503 is asked again, no sooner than its Retry-After
# says; any other invalid answer fails at once. A healthy node can still give
# that 503 after the last retry, while it admits a new graph or its store is
# under load. This fails too, unless the fifth argument is `warn`: then the read
# counts as no rows. Use `warn` only where no rows is a warning, never to prove
# absence.
rfc38_swm_read() {
  local node="$1" context="$2" sparql="$3" binding="$4" unavailable="${5:-fail}" frame http headers delay status retryable retries=0
  local DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-240}"
  headers=$(mktemp "${TMPDIR:-/tmp}/dkg-observation-headers.XXXXXX") || fail "no temporary file for a read"
  while :; do
    status=0; retryable=0
    frame=$(DEVNET_CAPTURE_HEADERS="$headers" devnet_query_api_frame "http://127.0.0.1:$(node_port "$node")" "$(node_token "$node")" \
      "$sparql" "{\"contextGraphId\":\"$context\",\"graphSuffix\":\"_shared_memory\"}") || true
    RFC38_ROWS=$(printf '%s' "$frame" | devnet_observe bindings "$binding" api) || status=$?
    [ "$status" -ne 0 ] && printf '%s' "$frame" | _rfc38_retryable_503 || break
    retryable=1
    delay=$(devnet_authority_retry_wait "$retries" "$headers") || break
    retries=$((retries + 1))
    sleep "$delay"
  done
  rm -f "$headers"
  http=$(printf '%s\n' "$frame" | sed -n 2p)
  if [ "$retryable" -eq 1 ] && [ "$unavailable" = warn ]; then
    warn "node $node cannot read the shared memory of $context yet (HTTP $http, still retryable after the last retry)"
    RFC38_ROWS='[]'; RFC38_ROW_COUNT=0
    return 0
  fi
  [ "$status" -eq 0 ] || fail "node $node gave no valid answer to a shared-memory read of $context (HTTP ${http:-none})"
  RFC38_ROW_COUNT=$(printf '%s' "$frame" | devnet_observe rows "$binding" api) || fail "no row count for a read of $context"
}
