#!/usr/bin/env bash
#
# OT-RFC-38 LU-6 C1 — MEMBER REVOCATION test.
#
# Validates the key-rotation contract spelled out in SPEC_CG_MEMORY_MODEL.md
# §LU-4 ("Sender-key rotation on membership change"). When a curator
# removes a member from a curated CG, subsequent SWM writes MUST be
# undecryptable to the removed member — even though the removed member
# is still gossip-reachable on the topic and still has older sender-key
# copies stashed locally.
#
# Test plan:
#
#   1. Curator (N5) creates curated CG with allowlist
#      [curator, M1=N6, M2=N4]. Both members join through the curator.
#   2. Curator writes 3 triples. Catchup on both members confirms
#      they can decrypt the pre-revocation batch.
#   3. Curator calls /api/context-graph/{id}/remove-participant for M2.
#      The allowlist on the curator's local store drops M2 + their
#      agent-delegation.
#   4. Curator writes 3 NEW triples (with different subjects so we can
#      tell the batches apart).
#   5. Assert:
#        - M1 catches up the new batch and can read all 6 triples.
#        - M2's store still holds the 3 triples of the first batch and
#          none of the second. One triple written after the removal that
#          reaches M2, from whichever node, fails the test.
#   6. The curator gives M1 a fresh sender key and M2 none.
#   7. M2's node is told to fetch the graph's shared memory from the
#      curator and from M1. It refuses by itself, as it reads the members
#      from the chain: no request leaves it, and nothing arrives.
#   8. (Sanity) Curator's own store has all 6 triples.
#
# Re-runnable: timestamp-suffixed CG id.
#
# Notes:
#   - A removed member keeps what it could already read: rotation goes
#     forward only (§LU-4). Step 5 asserts that too.
#   - The graph is registered, so every node reads its members from the
#     chain, where the curator removes M2. M1 therefore stops serving M2
#     without a message of its own.
#   - Doesn't validate on-chain ACK revocation.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-curated-join-helpers.sh
source "$SCRIPT_DIR/devnet-curated-join-helpers.sh"
# shellcheck source=devnet-privacy-helpers.sh
source "$SCRIPT_DIR/devnet-privacy-helpers.sh"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE=9201
CURATOR_NODE=5
M1_NODE=6
M2_NODE=4

log()  { echo "[rev] $*"; }
warn() { echo "[rev] WARN: $*" >&2; }
fail() { echo "[rev] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[rev] === $1 ==="; }

node_dir()   { echo "$DEVNET_DIR/node$1"; }
node_token() { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()  { echo $((API_PORT_BASE + $1 - 1)); }

restore_edges() {
  local result=$? node i healthy
  trap - EXIT
  for node in "$CURATOR_NODE" "$M1_NODE"; do
    "$SCRIPT_DIR/devnet.sh" restart-node "$node" >/dev/null 2>&1 \
      || { warn "cleanup could not restart edge $node"; result=1; }
    healthy=0
    for i in $(seq 1 90); do
      if curl -sS --max-time 1 -o /dev/null "http://127.0.0.1:$(node_port "$node")/api/status" 2>/dev/null; then
        healthy=1
        break
      fi
      sleep 1
    done
    [ "$healthy" -eq 1 ] || { warn "cleanup could not health-check edge $node"; result=1; }
  done
  exit "$result"
}
trap restore_edges EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token=$(node_token "$node")
  local -a curl_args=(-sS --max-time 240 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$data" ] && curl_args+=(-d "$data")
  curl_args+=("http://127.0.0.1:${port}${path}")
  curl "${curl_args[@]}"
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

CURATOR_AGENT=$(api_call "$CURATOR_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
M1_AGENT=$(api_call "$M1_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
M2_AGENT=$(api_call "$M2_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
CURATOR_PEER=$(devnet_json_field "$(api_call "$CURATOR_NODE" GET /api/agent/identity)" '.peerId')
M1_PEER=$(devnet_json_field "$(api_call "$M1_NODE" GET /api/agent/identity)" '.peerId')

STAMP=$(date +%s)
CG_ID="${CURATOR_AGENT}/rev-${STAMP}"

log "Curator:  $CURATOR_AGENT (node $CURATOR_NODE)"
log "M1:       $M1_AGENT (node $M1_NODE)"
log "M2:       $M2_AGENT (node $M2_NODE) [will be revoked]"
log "CG:       $CG_ID"

# ===========================================================================
act "1. Curator creates the CG; M1 and M2 join through the signed approval flow"
# ===========================================================================
ALLOWED='["'"$CURATOR_AGENT"'", "'"$M1_AGENT"'", "'"$M2_AGENT"'"]'

CREATE_CUR=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_ID", "name": "revocation ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": $ALLOWED,
  "register": true }
EOF
)")
ON_CHAIN_ID=$(parse_json "$CREATE_CUR" '.onChainId')
[ -n "$ON_CHAIN_ID" ] || fail "create+register failed: $CREATE_CUR"
log "✓ curated CG onChainId=$ON_CHAIN_ID"

devnet_join_curated_member "$M1_NODE" "$CURATOR_NODE" "$CG_ID" "$M1_AGENT" \
  || fail "M1 did not connect, join and subscribe to the curator's CG"
devnet_join_curated_member "$M2_NODE" "$CURATOR_NODE" "$CG_ID" "$M2_AGENT" \
  || fail "M2 did not connect, join and subscribe to the curator's CG"
sleep 3

# ===========================================================================
act "2. Curator writes pre-revocation batch (3 triples) and verifies both members catch up"
# ===========================================================================
PRE_QUADS=$(STAMP="$STAMP" CG_ID="$CG_ID" node -e '
  const stamp = process.env.STAMP;
  const cgId = process.env.CG_ID;
  const quads = [];
  for (const tag of ["pre-alpha","pre-beta","pre-gamma"]) {
    const entity = "urn:rev:" + stamp + "/" + tag;
    quads.push({ subject: entity, predicate: "http://schema.org/name", object: "\""+tag+"\"", graph: "" });
  }
  console.log(JSON.stringify({ contextGraphId: cgId, quads }));
')
WRITE_PRE=$(devnet_create_shared_ka "$CURATOR_NODE" "$PRE_QUADS")
[ "$(parse_json "$WRITE_PRE" '.triplesWritten')" = "3" ] || fail "pre-write expected 3 triples: $WRITE_PRE"
log "✓ pre-revocation: 3 triples written by curator"
sleep 3

# Codex PR #621 R2: /api/shared-memory/list isn't a daemon route.
# Use /api/query with SPARQL COUNT against the _shared_memory graph
# suffix so we're actually measuring local SWM state, not silently
# collapsing read failures to 0.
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

# Trigger catchup (best-effort, can fail), then SPARQL-count what's
# locally readable. Returns "" if the read failed — callers MUST
# distinguish that from a real zero count. NEVER collapses errors to 0.
count_triples() {
  local node="$1"
  api_call "$node" POST /api/shared-memory/catchup "$(cat <<EOF
{ "contextGraphId": "$CG_ID" }
EOF
)" >/dev/null 2>&1 || true
  local q; q=$(api_call "$node" POST /api/query "$(cat <<EOF
{ "contextGraphId": "$CG_ID", "graphSuffix": "_shared_memory",
  "sparql": "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://schema.org/name> ?o }" }
EOF
)")
  sparql_count "$q"
}

# Codex PR #621 R3: pre-revocation precondition must HARD-ASSERT,
# not just warn. If M2 never decrypts the pre-revocation batch,
# the post-revocation "<= 3" assertion can false-pass without ever
# proving key rotation worked. Bounded retry to absorb gossip
# latency, then fail if either member hasn't caught up.
wait_for_count_at_least() {
  local node="$1" who="$2" target="$3"
  local result=""
  for _ in $(seq 1 20); do
    result=$(count_triples "$node")
    if [ -n "$result" ] && [ "$result" -ge "$target" ] 2>/dev/null; then
      echo "$result"
      return 0
    fi
    sleep 1
  done
  fail "$who never reached ≥$target triples (last count: \"$result\") — pre-revocation handshake/catchup is broken; revocation test can't proceed."
}

log "Waiting for M1 + M2 to catch up the pre-revocation batch..."
M1_PRE=$(wait_for_count_at_least "$M1_NODE" "M1" 3)
M2_PRE=$(wait_for_count_at_least "$M2_NODE" "M2" 3)
log "✓ M1 sees $M1_PRE triples pre-revocation; M2 sees $M2_PRE triples"
CURATOR_LOG="$DEVNET_DIR/node${CURATOR_NODE}/daemon.log"
PRE_EPOCH=$(python3 - "$CURATOR_LOG" "$CG_ID" "$M2_AGENT" <<'PY'
import re, sys
path, graph, recipient = sys.argv[1:]
with open(path) as stream:
    epochs = {
        match.group(1)
        for line in stream
        if 'SWM sender-key setup send:' in line
        and f'contextGraph={graph}' in line
        and f'recipientAgent={recipient}' in line
        if (match := re.search(r'\bepoch=([0-9a-f]+)', line))
    }
if len(epochs) != 1:
    sys.exit('expected exactly one pre-revocation sender-key epoch for M2')
print(next(iter(epochs)))
PY
) || fail "cannot establish M2's pre-revocation sender-key epoch"

# ===========================================================================
act "3. Curator revokes M2"
# ===========================================================================
CG_ID_ENC=$(printf %s "$CG_ID" | sed 's/\//%2F/g')
REVOKE_RESP=$(api_call "$CURATOR_NODE" POST "/api/context-graph/${CG_ID_ENC}/remove-participant" "$(cat <<EOF
{ "agentAddress": "$M2_AGENT" }
EOF
)")
[ "$(parse_json "$REVOKE_RESP" '.ok')" = "true" ] || fail "revoke failed: $REVOKE_RESP"
log "✓ curator removed M2 from allowlist"
sleep 5

# Confirm allowlist update on the curator
PARTS_RESP=$(api_call "$CURATOR_NODE" GET "/api/context-graph/${CG_ID_ENC}/participants")
PARTICIPANTS_LIST=$(parse_json "$PARTS_RESP" '.allowedAgents.join(",")')
log "Curator's allowlist after revoke: $PARTICIPANTS_LIST"
case "$PARTICIPANTS_LIST" in
  *"$M2_AGENT"*) fail "M2 ($M2_AGENT) still in curator's allowlist after revoke" ;;
esac
case "$PARTICIPANTS_LIST" in
  *"$M1_AGENT"*) log "✓ M1 still on the allowlist" ;;
  *)             fail "M1 unexpectedly missing from the post-revoke allowlist" ;;
esac
# Bound the encryption assertion to setup sends after the successful revoke.
# Older setup sends belong to the pre-revocation membership and are valid.
POST_REVOKE_LOG_LINES=$(wc -l < "$CURATOR_LOG")

# ===========================================================================
act "4. Curator writes post-revocation batch (3 NEW triples)"
# ===========================================================================
POST_QUADS=$(STAMP="$STAMP" CG_ID="$CG_ID" node -e '
  const stamp = process.env.STAMP;
  const cgId = process.env.CG_ID;
  const quads = [];
  for (const tag of ["post-delta","post-epsilon","post-zeta"]) {
    const entity = "urn:rev:" + stamp + "/" + tag;
    quads.push({ subject: entity, predicate: "http://schema.org/name", object: "\""+tag+"\"", graph: "" });
  }
  console.log(JSON.stringify({ contextGraphId: cgId, quads }));
')
WRITE_POST=$(devnet_create_shared_ka "$CURATOR_NODE" "$POST_QUADS")
[ "$(parse_json "$WRITE_POST" '.triplesWritten')" = "3" ] || fail "post-write expected 3 triples: $WRITE_POST"
log "✓ post-revocation: 3 NEW triples written by curator"
sleep 8

# ===========================================================================
act "5. Assert M1 sees all 6, M2 only the 3 from before its removal"
# ===========================================================================
# Codex PR #621 follow-up: replace the single "sleep 3 + one shot
# read" with a bounded retry. Gossip / catchup latency between the
# curator's write and a member's final triple count is variable
# (especially under devnet load), and a one-shot snapshot reports
# the M1 partial state as a regression even though M1 would have
# caught up a second later. The retry collapses to a single read
# once M1 hits target and is cheap on the happy path.
wait_for_count_or_steady() {
  local node="$1" who="$2" target="$3"
  local last_read=""
  for _ in $(seq 1 30); do
    # `count_triples` is idempotent: it triggers a catchup and then
    # reads the SPARQL count. Re-invoking it is the retry loop.
    last_read=$(count_triples "$node")
    if [ -n "$last_read" ] && [ "$last_read" -ge "$target" ] 2>/dev/null; then
      printf '%s\n' "$last_read"
      return 0
    fi
    sleep 1
  done
  # Steady but-not-at-target — caller decides whether that's a
  # failure (M1 must reach target) or expected (M2 stuck at PRE
  # count is the headline revocation outcome).
  printf '%s\n' "${last_read:-}"
}

log "Polling for post-revocation steady state (up to 30s per peer)…"
M1_FINAL=$(wait_for_count_or_steady "$M1_NODE" "M1" 6)
M2_API_FINAL=$(wait_for_count_or_steady "$M2_NODE" "M2" 6)
CURATOR_FINAL=$(count_triples "$CURATOR_NODE")

# A removed member's scoped API query may return nothing while its data is on
# disk. Read node 4's store below the read gate. The three subjects from before
# the removal prove that this look sees the graph's data on M2.
m2_store_subjects() {
  local rows
  rows=$(devnet_storage_query "$DEVNET_DIR" "$(node_port "$M2_NODE")" \
    "SELECT DISTINCT ?s WHERE { GRAPH ?g { ?s <http://schema.org/name> ?o } FILTER(STRSTARTS(STR(?s), \"urn:rev:${STAMP}/\")) }" s bindings) \
    || fail "M2's store gave no valid answer (an embedded store can't be read from outside: start the devnet with Docker)"
  printf '%s' "$rows" | jq -r '.[].s.value' | sed "s|^urn:rev:${STAMP}/||" | sort | tr '\n' ' '
}
assert_m2_store() {
  local subjects
  subjects=$(m2_store_subjects)
  [ "$subjects" = "pre-alpha pre-beta pre-gamma " ] \
    || fail "$1: M2's store must hold pre-alpha, pre-beta and pre-gamma and nothing written after its removal, but holds: ${subjects:-nothing}"
  log "✓ $1: M2's store holds the 3 triples from before its removal and no later one"
}
assert_m2_store "after the second batch"
if [ -n "$M2_API_FINAL" ] && [ "$M2_API_FINAL" -gt 3 ]; then
  fail "M2's API answers $M2_API_FINAL triples after its removal, expected 3 at most"
fi

[ -n "$M1_FINAL" ]      || fail "M1 final read failed — can't measure post-revocation state"
[ -n "$CURATOR_FINAL" ] || fail "Curator final read failed — can't sanity-check the writer's own view"

log "Curator sees:  $CURATOR_FINAL triples"
log "M1 sees:       $M1_FINAL triples"
log "M2's API:      ${M2_API_FINAL:-no count} (pre=$M2_PRE)"

[ "$CURATOR_FINAL" -ge 6 ] || fail "curator final count=$CURATOR_FINAL expected ≥6 (own writes)"
[ "$M1_FINAL" -ge 6 ] || fail "REGRESSION: M1 sees $M1_FINAL triples post-revocation, expected 6 (M1 was NOT revoked — must continue receiving)"

# ===========================================================================
act "6. Encryption-side rotation: M2 must not receive the new sender-key epoch"
# ===========================================================================
# Direct fan-out need not broadcast to a revoked member at all. Inspect both
# setup sends and pending-package queueing: M1 must receive a fresh epoch,
# while M2 must receive neither a direct nor a deferred setup after removal.
POST_EPOCH=$(python3 - "$CURATOR_LOG" "$CG_ID" "$M1_AGENT" "$M2_AGENT" "$PRE_EPOCH" "$POST_REVOKE_LOG_LINES" <<'PY'
import itertools, re, sys
path, graph, member, revoked, pre, skip = sys.argv[1:]
by_recipient = {member: set(), revoked: set()}
with open(path) as stream:
    for line in itertools.islice(stream, int(skip), None):
        # A recipient without a peerId is queued before the direct-send log.
        # Other retryable sends log both a direct attempt and a queue event.
        if 'SWM sender-key setup for ' in line and 'queued' in line:
            queued_recipient = re.search(r'\bSWM sender-key setup for (0x[0-9a-fA-F]{40})\b', line)
            if queued_recipient and queued_recipient.group(1).lower() == revoked.lower():
                sys.exit('revoked member had a sender-key setup queued after removal')
        if 'SWM sender-key setup send:' not in line or f'contextGraph={graph}' not in line:
            continue
        recipient = re.search(r'\brecipientAgent=([^ ]+)', line)
        epoch = re.search(r'\bepoch=([0-9a-f]+)', line)
        if recipient and epoch:
            for agent in by_recipient:
                if recipient.group(1).lower() == agent.lower():
                    by_recipient[agent].add(epoch.group(1))
new_epochs = by_recipient[member] - {pre}
if not new_epochs:
    sys.exit('remaining member received no fresh sender-key epoch')
if by_recipient[revoked]:
    sys.exit('revoked member received a sender-key setup after removal')
print(','.join(sorted(new_epochs)))
PY
) || fail "ENCRYPTION-SIDE REGRESSION: curator did not rotate exclusively to current members"
log "✓ curator gave M1 fresh epoch $POST_EPOCH and sent no post-revoke setup to M2"

# ===========================================================================
act "7. The removed member's node refuses to fetch the graph's shared memory"
# ===========================================================================
# M2's own node already refuses, as it reads the members from the chain, so no
# request reaches the other nodes. What counts is that nothing arrives.
rfc38_outsider_catchup "$M2_NODE" "$CG_ID" "$CURATOR_PEER" "M2, told to ask the curator,"
rfc38_outsider_catchup "$M2_NODE" "$CG_ID" "$M1_PEER" "M2, told to ask M1,"
assert_m2_store "after both fetches"

log ""
log "================================================================"
log "  RFC-38 LU-6 C1 (member revocation): PASS"
log "================================================================"
log "  Curated CG:        $CG_ID  (onChainId=$ON_CHAIN_ID)"
log "  Pre-revoke:        3 triples; all 3 members could read."
log "  Revoked:           M2 ($M2_AGENT)"
log "  Post-revoke:       3 NEW triples; M1 reads all 6."
log "  Encryption-side:   ✓ curator rotated epoch for M1 without setting up M2."
log "  Removed member:    holds the 3 triples from before, none from after; its own node refuses to fetch more."
log "================================================================"
