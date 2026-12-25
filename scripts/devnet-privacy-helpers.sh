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

# RFC-38 suites. Caller supplies DEVNET_DIR, node_port, node_token, log, warn and
# a fail that exits 1; for the log checks also node_log, for the outsider checks
# api_call. An answer that is no evidence fails the suite with its HTTP status;
# the message never carries the body.

# How long a log line or a copy of the data may take: a private share whose
# direct send times out comes with the resend of a later 30 s round.
RFC38_WAIT_S="${RFC38_WAIT_S:-90}"

# The number of lines in a node's log now: what follows them is newer.
rfc38_log_mark() { wc -l < "$(node_log "$1")" 2>/dev/null | tr -d ' ' || echo 0; }

# Wait until a node's log has a line newer than a mark that matches a pattern
# (node, mark, extended regular expression). The line goes to RFC38_LINE.
rfc38_log_wait() {
  local node="$1" mark="$2" pattern="$3" new end=$((SECONDS + RFC38_WAIT_S))
  while :; do
    new=$(tail -n "+$((mark + 1))" "$(node_log "$node")")
    RFC38_LINE=$(grep -iE "$pattern" <<<"$new" | sed -n 1p) || true
    [ -z "$RFC38_LINE" ] || return 0
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 1
  done
}

# Connect a member's node to the curator's before anything is created: node of the
# member, node of the curator. Two light nodes that were only just started have no
# connection to each other and make none by themselves. The curator's sender key and
# the member's catch-up then fail, and each failure puts off the next try.
rfc38_connect_member() {
  devnet_connect_member_to_curator "$1" "$2" \
    || fail "the member (node $1) could not connect to the curator (node $2), so nothing that follows can be judged: $DEVNET_CONNECT_ANSWER"
  log "✓ the member (node $1) is connected to the curator (node $2)"
}

# A member asks the curator for a catch-up until the curator's log shows that it let
# the member in: member's node, its agent, context graph, curator's node and peer id,
# more fields of the request. The member's node may still be reading the registration;
# its answer names no error then. The last answer is in RFC38_ANSWER. The failure says
# so when the member's last request did not reach the curator at all.
rfc38_catchup_served() {
  local member="$1" agent="$2" cg="$3" curator="$4" peer="$5" more="${6:-}" body mark member_mark attempt last why=""
  body="{\"contextGraphId\":\"$cg\",\"peerId\":\"$peer\"${more:+,$more}}"
  mark=$(rfc38_log_mark "$curator"); member_mark=$(rfc38_log_mark "$member")
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    RFC38_ANSWER=$(api_call "$member" POST /api/shared-memory/catchup "$body")
    log "member catchup response (attempt $attempt): $RFC38_ANSWER"
    if RFC38_WAIT_S="${RFC38_ATTEMPT_WAIT_S:-20}" rfc38_log_wait "$curator" "$mark" "sync auth for \"$cg\": .*signer=$agent .*allowed=true"; then return 0; fi
  done
  last=$(tail -n "+$((member_mark + 1))" "$(node_log "$member")" | grep -E "host-catchup (undelivered to|denied by)=$peer cg=$cg:" | tail -n 1) || true
  case "$last" in *"undelivered to="*) why="; the member's node could not reach the curator: ${last#*"cg=$cg: "}" ;; esac
  fail "the curator's log has no 'sync auth ... allowed=true' for the member's catch-up of $cg$why (last answer: $RFC38_ANSWER)"
}

# Wait until a node knows a registered graph from the chain: node, on-chain id. Only
# then does it judge that graph by the members on chain; before, it goes by its own
# allowlist, or skips the graph because it cannot tell yet.
rfc38_wait_registration() {
  rfc38_log_wait "$1" 0 "Discovered on-chain context graph $2[^0-9]" \
    || fail "node $1 has not seen the registration of context graph $2 after ${RFC38_WAIT_S} s, so it cannot judge who is a member"
}

# A catch-up from one peer that must bring nothing: node, context graph, peer,
# who asks. The answer has no field for a refusal: the route answers HTTP 200
# and counts what was stored and whom it asked. The count is 0 too when the
# asking node refused by itself, so RFC38_PEERS_ASKED says whether the request
# went to that peer at all. The answer is logged, as it carries counts and peer
# errors; a read's answer is not.
rfc38_outsider_catchup() {
  local node="$1" context="$2" peer="$3" who="$4" frame http counts total
  # The route takes up to 110 s for a peer, longer under gossip load.
  local DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-240}"
  frame=$(devnet_capture -X POST -H "Authorization: Bearer $(node_token "$node")" -H 'Content-Type: application/json' \
    --data "{\"contextGraphId\":\"$context\",\"peerId\":\"$peer\"}" \
    "http://127.0.0.1:$(node_port "$node")/api/shared-memory/catchup") || true
  http=$(printf '%s\n' "$frame" | sed -n 2p)
  log "$who catchup response (HTTP ${http:-none}): $(printf '%s\n' "$frame" | tail -n +3)"
  counts=$(printf '%s' "$frame" | node -e '
    const [exit, http, ...body] = require("node:fs").readFileSync(0, "utf8").split("\n");
    let answer;
    try { answer = JSON.parse(body.join("\n")); } catch { /* no answer */ }
    const count = value => Number.isInteger(value) && value >= 0;
    const { totalInsertedTriples: total, peersAttempted: asked, results } = answer ?? {};
    if (exit !== "0" || http !== "200" || answer?.error !== undefined || !count(total) || !count(asked)) process.exit(2);
    const sent = Array.isArray(results) && results.some(result => result?.peerId === process.argv[1]);
    console.log(total, asked > 0 && !sent ? "another" : asked);
  ' "$peer") || fail "$who catchup proves nothing (HTTP ${http:-none}): the answer has no valid totalInsertedTriples and peersAttempted"
  total=${counts% *}; RFC38_PEERS_ASKED=${counts#* }
  [ "$total" = 0 ] || fail "$who got $total triples of $context — expected 0"
  log "✓ $who catchup inserted 0 triples"
}

# A node that isn't a member gets nothing, and the one that has to refuse did:
#   curator  for a graph that isn't registered. The asking node knows no better
#            than its own allowlist, so its request goes out, and the curator's
#            log must show the refusal of this agent.
#   itself   for a registered graph. The asking node reads the members on chain
#            and refuses by itself: it asks no peer, and its own log says why.
#            This says nothing about what the curator would have answered.
# Arguments: who refuses, asking node, its agent, context graph, curator node,
# curator peer, who asks, and for `itself` the graph's on-chain id. The asking node
# first creates the graph for itself.
rfc38_outsider_gets_nothing() {
  local refuser="$1" node="$2" agent="$3" context="$4" curator="$5" peer="$6" who="$7" own_mark curator_mark
  [ "$refuser" != itself ] || rfc38_wait_registration "$node" "$8"
  own_mark=$(rfc38_log_mark "$node")
  api_call "$node" POST /api/context-graph/create "{\"id\":\"$context\",\"name\":\"$who local\",\"accessPolicy\":1,\"publishPolicy\":0,\"allowedAgents\":[\"$agent\"]}" >/dev/null || true
  curator_mark=$(rfc38_log_mark "$curator")
  rfc38_outsider_catchup "$node" "$context" "$peer" "$who"
  case "$refuser" in
    curator)
      [ "$RFC38_PEERS_ASKED" = 1 ] || fail "the request of $who did not go to the curator (peers asked: $RFC38_PEERS_ASKED), so nothing shows that the curator refuses it"
      rfc38_log_wait "$curator" "$curator_mark" "sync auth for \"$context\": .*signer=$agent .*allowed=false|Denied member-recovery sync request for \"$context\": signer $agent " \
        || fail "the curator's log has no refusal of $who for $context since the request"
      log "✓ the curator refused $who: ${RFC38_LINE#*\] }" ;;
    itself)
      [ "$RFC38_PEERS_ASKED" = 0 ] || fail "$who asked $RFC38_PEERS_ASKED peer(s) for a registered graph it is no member of — its own node should have refused"
      rfc38_log_wait "$node" "$own_mark" "denied for \"$context\": local node is not authorized" \
        || fail "$who asked nobody for $context, but its log does not say that it is not authorized"
      log "✓ the node of $who refused by itself and asked nobody (the graph is registered): ${RFC38_LINE#*\] }" ;;
    *) fail "rfc38_outsider_gets_nothing: unknown refuser '$refuser'" ;;
  esac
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
# With RFC38_LAYER=verifiable-memory it reads what is published instead.
# Leaves the validated rows in RFC38_ROWS (JSON) and their number in
# RFC38_ROW_COUNT. A retryable 503 is asked again, no sooner than its Retry-After
# says; any other invalid answer fails at once. A healthy node can still give
# that 503 after the last retry, while it admits a new graph or its store is
# under load. This fails too, unless the fifth argument is `warn`: then the read
# counts as no rows. Use `warn` only where no rows is a warning, never to prove
# absence.
rfc38_swm_read() {
  local node="$1" context="$2" sparql="$3" binding="$4" unavailable="${5:-fail}" frame http headers delay status retryable retries=0
  local layer="${RFC38_LAYER:-shared-memory}" scope='"graphSuffix":"_shared_memory"'
  [ "$layer" = shared-memory ] || scope="\"view\":\"$layer\""
  local DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-240}"
  headers=$(mktemp "${TMPDIR:-/tmp}/dkg-observation-headers.XXXXXX") || fail "no temporary file for a read"
  while :; do
    status=0; retryable=0
    frame=$(DEVNET_CAPTURE_HEADERS="$headers" devnet_query_api_frame "http://127.0.0.1:$(node_port "$node")" "$(node_token "$node")" \
      "$sparql" "{\"contextGraphId\":\"$context\",$scope}") || true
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
    warn "node $node cannot read the ${layer/-/ } of $context yet (HTTP $http, still retryable after the last retry)"
    RFC38_ROWS='[]'; RFC38_ROW_COUNT=0
    return 0
  fi
  [ "$status" -eq 0 ] || fail "node $node gave no valid answer to a $layer read of $context (HTTP ${http:-none})"
  RFC38_ROW_COUNT=$(printf '%s' "$frame" | devnet_observe rows "$binding" api) || fail "no row count for a read of $context"
}

# Wait until a node's own copy of a context graph holds every quad of a write:
# node, context graph, the write's payload ({ "quads": [...] }), who that is.
# Subject, predicate and object must match, so what the caller then does with
# the payload it does with data this node really has. RFC38_LAYER as above.
rfc38_wait_quads() {
  local node="$1" context="$2" payload="$3" who="$4" layer="${RFC38_LAYER:-shared-memory}" total prefix held=0 i
  read -r total prefix <<<"$(PAYLOAD="$payload" node -e '
    const subjects = JSON.parse(process.env.PAYLOAD).quads.map(quad => quad.subject);
    let prefix = subjects[0];
    while (!subjects.every(subject => subject.startsWith(prefix))) prefix = prefix.slice(0, -1);
    console.log(subjects.length, prefix);
  ')"
  [ "${total:-0}" -ge 1 ] && [ -n "$prefix" ] || fail "no quads to look for on node $node"
  for ((i = 0; i < RFC38_WAIT_S / 2; i++)); do
    [ "$i" -eq 0 ] || sleep 2
    rfc38_swm_read "$node" "$context" "SELECT ?s ?p ?o WHERE { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), \"$prefix\")) }" s warn
    held=$(PAYLOAD="$payload" ROWS="$RFC38_ROWS" node -e '
      const plain = o => String(o).replace(/\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#string>$/, "");
      const key = (s, p, o) => JSON.stringify([s, p, plain(o)]);
      const rows = new Set(JSON.parse(process.env.ROWS).map(row => key(row.s, row.p, row.o)));
      console.log(JSON.parse(process.env.PAYLOAD).quads.filter(quad => rows.has(key(quad.subject, quad.predicate, quad.object))).length);
    ')
    if [ "$held" = "$total" ]; then
      log "✓ $who (node $node) holds all $total written triples in its own ${layer/-/ }"
      return 0
    fi
  done
  fail "$who (node $node) holds $held of the $total written triples in its own ${layer/-/ } of $context after about ${RFC38_WAIT_S} s"
}

# Wait until a node's own shared memory holds a batch-rejection record: node,
# context graph, digest, who that is. The record has 8 triples.
rfc38_wait_rejection_record() {
  local i
  for ((i = 0; i < RFC38_WAIT_S / 2; i++)); do
    [ "$i" -eq 0 ] || sleep 2
    rfc38_swm_read "$1" "$2" "SELECT ?p ?o WHERE { <did:dkg:batch-rejection:$3> ?p ?o }" p warn
    [ "$RFC38_ROW_COUNT" -lt 4 ] || { log "✓ $4 has the rejection record in its shared memory ($RFC38_ROW_COUNT triples)"; return 0; }
  done
  fail "$4 (node $1) has $RFC38_ROW_COUNT triples of the rejection record $3, expected at least 4, after about ${RFC38_WAIT_S} s"
}

# How often a graph pattern matches in the store of a node, past the access
# rules of its API: node, pattern. The number goes to RFC38_STORE_ROWS. A store
# that can't be read, or has no triples at all, fails: it would prove nothing.
rfc38_store_rows() {
  RFC38_STORE_ROWS=$(devnet_storage_query "$DEVNET_DIR" "$(node_port "$1")" "SELECT ?g WHERE { GRAPH ?g { $2 } }" g rows) \
    || fail "the store of node $1 could not be read, so nothing shows what it holds"
}

# A literal value is in the store of a member and not in the store of another
# node: member's node, the other node, the value, what it is. The same query
# must find it at the member first.
rfc38_only_member_stores() {
  rfc38_store_rows "$1" "?s ?p \"$3\""
  [ "$RFC38_STORE_ROWS" -ge 1 ] || fail "control: $4 is not in the store of node $1, which has it, so its absence elsewhere shows nothing"
  rfc38_store_rows "$2" "?s ?p \"$3\""
  [ "$RFC38_STORE_ROWS" = 0 ] || fail "the store of node $2 holds $4 ($RFC38_STORE_ROWS rows), but that node is no member"
  log "✓ $4 is in the store of node $1 and not in the store of node $2"
}

# Subscribe a node to a registered public graph: node, context graph, whether
# to bring its shared memory too. 429 and 503 are asked again.
rfc38_subscribe() {
  local node="$1" context="$2" shared="${3:-true}" answer status i
  for ((i = 0; i < 12; i++)); do
    [ "$i" -eq 0 ] || sleep 5
    answer=$(api_call_with_status "$node" POST /api/context-graph/subscribe "{\"contextGraphId\":\"$context\",\"includeSharedMemory\":$shared}") || true
    status=${answer##*$'\n'}
    case "$status" in
      200) grep -qF "\"subscribed\":\"$context\"" <<<"$answer" || fail "node $node subscribed to something else than $context: $answer"
           return 0 ;;
      429|503) log "node $node: subscribe put off (HTTP $status)" ;;
      *) fail "node $node could not subscribe to $context (HTTP ${status:-none}): $answer" ;;
    esac
  done
  fail "node $node could not subscribe to $context within a minute (HTTP $status)"
}
