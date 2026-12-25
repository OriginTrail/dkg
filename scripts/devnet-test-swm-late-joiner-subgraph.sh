#!/usr/bin/env bash
#
# A member that joins late gets the shared memory of a private graph, of the
# graph itself and of its sub-graphs, on a running six-node devnet:
#
#   • The curator (node 5) creates a private graph with itself as the only
#     member, and a sub-graph. It shares 5 triples into the sub-graph and 3
#     into the graph itself, so that a failure says which of the two is missing.
#   • The late joiner (node 1) signs a join request, and the curator approves it.
#   • The late joiner must hold 5 and 3, without asking for anything more.
#   • The curator shares as much again. That must arrive too: a member gets
#     what was there before it joined and what comes after.
#   • From the moment the late joiner holds the first shares, its log must not
#     say that its subscription to this graph's shared memory was denied.
#
# Right after the approval the log can still say so once, although nothing
# refused the node: the check runs before everything it needs has arrived, and
# is repeated afterwards. Such an early line is reported and doesn't fail.
#
# Talks ONLY to the daemon HTTP API. Re-runnable: every CG id is
# timestamp-suffixed.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-curated-join-helpers.sh
source "$SCRIPT_DIR/devnet-curated-join-helpers.sh"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
CURATOR_NODE="${CURATOR_NODE:-5}"
LATE_JOINER_NODE="${LATE_JOINER_NODE:-1}"
SUB_GRAPH_NAME="${SUB_GRAPH_NAME:-ai-tools}"
SUB_GRAPH_TRIPLES="${SUB_GRAPH_TRIPLES:-5}"
ROOT_TRIPLES="${ROOT_TRIPLES:-3}"
# The longest wait for shares to arrive.
POST_APPROVAL_WAIT_S="${POST_APPROVAL_WAIT_S:-180}"

log()  { echo "[swm-lj-sg] $*"; }
fail() { echo "[swm-lj-sg] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[swm-lj-sg] === $1 ==="; }

node_dir()    { echo "$DEVNET_DIR/node$1"; }
node_token()  { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()   { echo $((API_PORT_BASE + $1 - 1)); }
node_log()    { echo "$(node_dir "$1")/daemon.log"; }

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token=$(node_token "$node")
  local -a curl_args=(-sS --max-time 60 -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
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

# Bare numeric value out of a SPARQL bindings response. Matches the
# helper used by the existing rfc38-late-joiner script so behaviour
# stays consistent across the suite.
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

build_swm_payload() {
  local cg_id="$1" n="$2" label="$3" sub_graph="${4:-}"
  CG_ID="$cg_id" N="$n" LABEL="$label" SUB="$sub_graph" node -e '
    const cgId = process.env.CG_ID;
    const n = parseInt(process.env.N, 10);
    const label = process.env.LABEL;
    const sub = process.env.SUB || "";
    const quads = [];
    for (let i = 0; i < n; i++) {
      quads.push({
        subject: "urn:swm-lj-sg:" + label + ":e" + i,
        predicate: "http://schema.org/name",
        object: "\"value-" + label + "-" + i + "\"",
        graph: "did:dkg:context-graph:" + cgId,
      });
    }
    const out = { contextGraphId: cgId, quads };
    if (sub) out.subGraphName = sub;
    console.log(JSON.stringify(out));
  '
}

# Prints a node's number of shared triples, of a sub-graph or (without a name)
# of the graph itself; nothing when the answer can't be read.
swm_count() {
  local node="$1" sub_graph="${2:-}" body answer
  body=$(CG_ID="$CG_ID" SUB="$sub_graph" node -e '
    const { CG_ID: contextGraphId, SUB: subGraphName } = process.env;
    console.log(JSON.stringify({ contextGraphId, ...(subGraphName ? { subGraphName } : {}), graphSuffix: "_shared_memory",
      sparql: "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://schema.org/name> ?o }" }));')
  answer=$(api_call "$node" POST /api/query "$body") || answer=''
  sparql_count "$answer"
}

# Waits until the late joiner holds these numbers of shared triples.
wait_for_shares() {
  local want_sub="$1" want_root="$2" what="$3" start got_sub got_root
  start=$(date +%s)
  while :; do
    got_sub=$(swm_count "$LATE_JOINER_NODE" "$SUB_GRAPH_NAME")
    got_root=$(swm_count "$LATE_JOINER_NODE")
    if [ "$got_sub" = "$want_sub" ] && [ "$got_root" = "$want_root" ]; then
      log "✓ late joiner holds $what after $(( $(date +%s) - start ))s: sub-graph=$got_sub root=$got_root"
      return 0
    fi
    [ $(( $(date +%s) - start )) -lt "$POST_APPROVAL_WAIT_S" ] \
      || fail "late joiner doesn't hold $what after ${POST_APPROVAL_WAIT_S}s: sub-graph='$got_sub' (expected $want_sub), root='$got_root' (expected $want_root)"
    sleep 2
  done
}

# The curator shares triples into the sub-graph, or (without a name) into the graph itself.
curator_shares() {
  local count="$1" label="$2" sub_graph="${3:-}" payload answer written
  payload=$(build_swm_payload "$CG_ID" "$count" "$label" "$sub_graph")
  answer=$(devnet_create_shared_ka "$CURATOR_NODE" "$payload")
  written=$(parse_json "$answer" '.triplesWritten') || written=''
  [ "$written" = "$count" ] || fail "expected $count triples written for $label, got '$written' (response: $answer)"
}

CURATOR_IDENTITY=$(api_call "$CURATOR_NODE" GET /api/agent/identity)
CURATOR_AGENT=$(printf '%s' "$CURATOR_IDENTITY" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
CURATOR_PEER=$(printf  '%s' "$CURATOR_IDENTITY" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')
LATE_JOINER_IDENTITY=$(api_call "$LATE_JOINER_NODE" GET /api/agent/identity)
LATE_JOINER_AGENT=$(printf '%s' "$LATE_JOINER_IDENTITY" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
LATE_JOINER_PEER=$(printf  '%s' "$LATE_JOINER_IDENTITY" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')

log "Curator:     $CURATOR_AGENT (node $CURATOR_NODE, peer=$CURATOR_PEER)"
log "Late joiner: $LATE_JOINER_AGENT (node $LATE_JOINER_NODE, peer=$LATE_JOINER_PEER)"

STAMP=$(date +%s)
CG_ID="${CURATOR_AGENT}/swm-lj-sg-${STAMP}"

# ===========================================================================
act "STEP 1: curator creates CG with allowlist=[curator] only (late joiner NOT pre-allowlisted)"
# ===========================================================================
CR=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_ID", "name": "swm-lj-sg ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT"],
  "register": true }
EOF
)")
ON_CHAIN=$(parse_json "$CR" '.onChainId')
[ -n "$ON_CHAIN" ] || fail "curator CG create failed: $CR"
log "✓ created curated CG: onChainId=$ON_CHAIN"

# ===========================================================================
act "STEP 2: curator creates sub-graph \"$SUB_GRAPH_NAME\""
# ===========================================================================
SG_RESP=$(api_call "$CURATOR_NODE" POST /api/sub-graph/create "$(cat <<EOF
{ "contextGraphId": "$CG_ID", "subGraphName": "$SUB_GRAPH_NAME" }
EOF
)")
SG_CREATED=$(parse_json "$SG_RESP" '.created')
[ "$SG_CREATED" = "$SUB_GRAPH_NAME" ] || fail "sub-graph create failed: $SG_RESP"
log "✓ sub-graph \"$SUB_GRAPH_NAME\" created"

# ===========================================================================
act "STEP 3: curator publishes $SUB_GRAPH_TRIPLES SWM triples into sub-graph + $ROOT_TRIPLES into root"
# ===========================================================================
curator_shares "$SUB_GRAPH_TRIPLES" sub "$SUB_GRAPH_NAME"
curator_shares "$ROOT_TRIPLES" root
NC_SUB=$(swm_count "$CURATOR_NODE" "$SUB_GRAPH_NAME")
NC_ROOT=$(swm_count "$CURATOR_NODE")
[ "$NC_SUB" = "$SUB_GRAPH_TRIPLES" ] && [ "$NC_ROOT" = "$ROOT_TRIPLES" ] \
  || fail "the curator itself holds sub-graph='$NC_SUB' root='$NC_ROOT', expected $SUB_GRAPH_TRIPLES and $ROOT_TRIPLES"
log "✓ curator holds sub-graph=$NC_SUB and root=$NC_ROOT"

# ===========================================================================
act "STEP 4: late joiner signs a join delegation"
# ===========================================================================
SIGN_RESP=$(api_call "$LATE_JOINER_NODE" POST "/api/context-graph/$(printf '%s' "$CG_ID" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(encodeURIComponent(d)))')/sign-join" "{}")
SIGN_OK=$(parse_json "$SIGN_RESP" '.ok')
[ "$SIGN_OK" = "true" ] || fail "sign-join failed: $SIGN_RESP"
DELEGATION_JSON=$(printf '%s' "$SIGN_RESP" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.stringify(JSON.parse(d).delegation)))')
log "✓ late joiner signed delegation (agent=$LATE_JOINER_AGENT)"

# ===========================================================================
act "STEP 5: late joiner sends request-join to curator (peer=$CURATOR_PEER)"
# ===========================================================================
REQ_BODY=$(DELEGATION="$DELEGATION_JSON" CURATOR_PEER="$CURATOR_PEER" node -e '
  const out = {
    delegation: JSON.parse(process.env.DELEGATION),
    curatorPeerId: process.env.CURATOR_PEER,
    agentName: "swm-lj-sg-test",
  };
  console.log(JSON.stringify(out));
')
REQ_RESP=$(api_call "$LATE_JOINER_NODE" POST "/api/context-graph/$(printf '%s' "$CG_ID" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(encodeURIComponent(d)))')/request-join" "$REQ_BODY")
REQ_STATUS=$(parse_json "$REQ_RESP" '.status')
[ "$REQ_STATUS" = "pending" ] \
  || fail "request-join expected status=pending, got '$REQ_STATUS' (response: $REQ_RESP)"
log "✓ join request sent"

devnet_wait_curated_join_pending "$CURATOR_NODE" "$CG_ID" "$LATE_JOINER_AGENT" 180 \
  || fail "the curator doesn't list the join request after 180s"

# ===========================================================================
act "STEP 6: curator approves the join"
# ===========================================================================
APPROVE_RESP=$(api_call "$CURATOR_NODE" POST "/api/context-graph/$(printf '%s' "$CG_ID" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(encodeURIComponent(d)))')/approve-join" "$(cat <<EOF
{ "agentAddress": "$LATE_JOINER_AGENT" }
EOF
)")
APPROVE_STATUS=$(parse_json "$APPROVE_RESP" '.status')
[ "$APPROVE_STATUS" = "approved" ] \
  || fail "approve-join expected status=approved, got '$APPROVE_STATUS' (response: $APPROVE_RESP)"
log "✓ curator approved late joiner"

# ===========================================================================
act "STEP 7: the late joiner gets what was shared before it joined"
# ===========================================================================
wait_for_shares "$SUB_GRAPH_TRIPLES" "$ROOT_TRIPLES" "the shares from before it joined"
LATE_LOG=$(node_log "$LATE_JOINER_NODE")
# The log is read in the place where the approval of this graph must be: without
# that line it is the wrong log, and "no denial" would say nothing.
grep -qF "Join request approved for \"$CG_ID\"" "$LATE_LOG" \
  || fail "the late joiner's log ($LATE_LOG) doesn't have the approval for this graph"
LOG_LINES=$(wc -l < "$LATE_LOG" | tr -d '[:space:]')
# Lines that say the node may not follow this graph's shared memory, or no longer.
denials() { grep -cF -e "SWM gossip subscription denied for \"$CG_ID\"" -e "SWM gossip unsubscribed for \"$CG_ID\": local node is no longer authorized" || true; }
EARLY=$(head -n "$LOG_LINES" "$LATE_LOG" | denials)
[ "$EARLY" = "0" ] || log "NOTE: until then the log said $EARLY time(s) that the subscription was denied, although nothing refused this node"

# ===========================================================================
act "STEP 8: the late joiner gets what is shared after it joined"
# ===========================================================================
curator_shares "$SUB_GRAPH_TRIPLES" sub-later "$SUB_GRAPH_NAME"
curator_shares "$ROOT_TRIPLES" root-later
wait_for_shares "$(( SUB_GRAPH_TRIPLES * 2 ))" "$(( ROOT_TRIPLES * 2 ))" "the later shares too"

# ===========================================================================
act "STEP 9: no denied subscription in the log once the member has its data"
# ===========================================================================
LATER=$(tail -n "+$(( LOG_LINES + 1 ))" "$LATE_LOG" | denials)
[ "$LATER" = "0" ] || fail "the late joiner's log says $LATER time(s) that its subscription to this graph was denied, after it had the data"
log "✓ none"

echo ""
log "PASS: a late joiner holds what was shared before and after it joined, in the graph and in its sub-graph ($CG_ID)"
