#!/usr/bin/env bash
#
# DKG V10 Devnet Test — Private Project Sharing & WM Isolation
#
# Covers:
#   - Private project creation with curated access
#   - Join request flow (refuse → request → approve → auto-sync)
#   - WM assertion isolation (data + metadata must NOT leak to peers)
#   - SWM promotion and cross-node sync
#   - Late joiner scenario (joins after data promoted)
#   - Multi-participant WM isolation (each participant's WM is private)
#   - Import-file WM isolation
#   - Promote after import-file (wallet address vs peerId graph URI match)
#   - Members approved one after the other receive each other's shares
#   - Publish SWM → VM (on-chain), VM sync, VM visibility, clearAfter semantics
#
# Prerequisites: 5-node devnet running (./scripts/devnet.sh start 5)
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$SCRIPT_DIR/../.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
N1_PORT=$((API_PORT_BASE)); N2_PORT=$((API_PORT_BASE + 1))
N3_PORT=$((API_PORT_BASE + 2)); N4_PORT=$((API_PORT_BASE + 3)); N5_PORT=$((API_PORT_BASE + 4))

PASS=0; FAIL=0; WARN=0
DEVNET_TMPDIR="${TMPDIR:-/tmp}"

c() {
  curl -sS --max-time 30 --connect-timeout 5 \
    -H "Authorization: Bearer $AUTH" -H "Content-Type: application/json" "$@"
}

# Adapter for devnet-publish-helpers.sh (node-numbered API calls).
api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port=$((API_PORT_BASE + node - 1))
  if [ -n "$data" ]; then
    c -X "$method" "http://127.0.0.1:${port}${path}" -d "$data"
  else
    c -X "$method" "http://127.0.0.1:${port}${path}"
  fi
}
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"

ok()   { PASS=$((PASS+1)); echo "  [PASS] $1"; }
fail() { FAIL=$((FAIL+1)); echo "  [FAIL] $1"; }
warn() { WARN=$((WARN+1)); echo "  [WARN] $1"; }
skip() { echo "  [SKIP] $1"; }

json_get() {
  echo "$1" | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  keys='$2'.split('.')
  for k in keys:
    if isinstance(d,dict): d=d.get(k)
    elif isinstance(d,list) and k.isdigit(): d=d[int(k)]
    else: d=None
  if d is None: print('__NONE__')
  elif isinstance(d,bool): print('true' if d else 'false')
  else: print(d)
except: print('__ERR__')
" 2>/dev/null
}

check() {
  local desc="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then ok "$desc"; else fail "$desc (expected=$expected, got=$actual)"; fi
}

# shellcheck source=devnet-sharing-helpers.sh
source "$SCRIPT_DIR/devnet-sharing-helpers.sh"
# Reads that had to be asked again after a retryable read-authority 503 are counted here.
SHARING_RETRY_LOG=$(mktemp "${TMPDIR:-/tmp}/dkg-sharing-retries.XXXXXX")
export SHARING_RETRY_LOG
trap 'rm -f "$SHARING_RETRY_LOG"' EXIT

q() { echo "{\"subject\":\"$1\",\"predicate\":\"$2\",\"object\":\"$3\",\"graph\":\"\"}"; }
ql() { echo "{\"subject\":\"$1\",\"predicate\":\"$2\",\"object\":\"\\\"$3\\\"\",\"graph\":\"\"}"; }

# Every curator in this suite is Node 1.
# Write a draft into working memory: label, port, context graph, name, quads, their number.
# A member's node may still be catching the graph up; its retryable answer is asked again.
wm_draft() {
  local label="$1" port="$2" cg="$3" name="$4" quads="$5" count="$6" i answer=""
  for i in $(seq 1 12); do
    c -X POST "http://127.0.0.1:$port/api/knowledge-assets" -d "{\"contextGraphId\":\"$cg\",\"name\":\"$name\"}" > /dev/null
    answer=$(c -X POST "http://127.0.0.1:$port/api/knowledge-assets/$name/wm/write" -d "{\"contextGraphId\":\"$cg\",\"quads\":[$quads]}")
    [[ "$(json_get "$answer" retryable)" == "true" ]] || break
    sleep 5
  done
  [[ "$(json_get "$answer" written)" == "$count" ]] && ok "$label" || fail "$label: ${answer:0:200}"
}

# Share a draft into shared memory: label, port, context graph, name.
swm_share() {
  local answer count
  answer=$(c -X POST "http://127.0.0.1:$2/api/knowledge-assets/$4/swm/share" -d "{\"contextGraphId\":\"$3\"}")
  count=$(json_get "$answer" promotedCount)
  [[ "$count" =~ ^[1-9][0-9]*$ ]] && ok "$1 ($count triples)" || fail "$1: ${answer:0:200}"
}

# Sign a join request on a node and send it to the curator: label, port, context graph.
request_join() {
  local signed body answer
  signed=$(c -X POST "http://127.0.0.1:$2/api/context-graph/$3/sign-join" -d "{\"curatorPeerId\":\"$N1_PEER\"}")
  # /request-join expects the signed delegation together with the curator's peer id.
  body=$(python3 -c "import json,sys; d=json.loads(sys.argv[1]); d['curatorPeerId']='$N1_PEER'; print(json.dumps(d))" "$signed")
  answer=$(c -X POST "http://127.0.0.1:$2/api/context-graph/$3/request-join" -d "$body")
  [[ "$(json_get "$answer" ok)" == "true" ]] && ok "$1 submitted a join request" || fail "$1 join request: ${answer:0:200}"
}

# The curator sees exactly this agent's request and approves it: label, context graph, agent.
approve_join() {
  local requests="" pending="" answer i
  for i in $(seq 1 60); do
    requests=$(c "http://127.0.0.1:${N1_PORT}/api/context-graph/$2/join-requests")
    pending=$(echo "$requests" | python3 -c '
import sys,json
print(sum(r.get("status")=="pending" and r.get("agentAddress","").lower()==sys.argv[1].lower() for r in json.load(sys.stdin).get("requests",[])))' "$3" 2>/dev/null)
    [[ "$pending" == "1" ]] && break
    sleep 1
  done
  [[ "$pending" == "1" ]] && ok "Node 1 sees the pending request of $1" || fail "Node 1 has no pending request of $1: ${requests:0:200}"
  answer=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/$2/approve-join" -d "{\"agentAddress\":\"$3\"}")
  [[ "$(json_get "$answer" ok)" == "true" ]] && ok "Node 1 approved $1" || fail "Approval of $1: ${answer:0:200}"
}

get_self_address() {
  local port=$1
  curl -sS --max-time 5 -H "Authorization: Bearer $AUTH" \
    "http://127.0.0.1:$port/api/agents" 2>/dev/null | python3 -c "
import sys,json
d=json.load(sys.stdin)
for a in d.get('agents',[]):
  if a.get('connectionStatus')=='self':
    print(a['agentAddress']); break
" 2>/dev/null
}

get_self_peer_id() {
  local port=$1
  curl -sS --max-time 5 -H "Authorization: Bearer $AUTH" \
    "http://127.0.0.1:$port/api/agents" 2>/dev/null | python3 -c "
import sys,json
d=json.load(sys.stdin)
for a in d.get('agents',[]):
  if a.get('connectionStatus')=='self':
    print(a.get('peerId','')); break
" 2>/dev/null
}

if [[ -n "${DKG_AUTH:-}" ]]; then
  AUTH="$DKG_AUTH"
elif [[ -f "$DEVNET_DIR/node1/auth.token" ]]; then
  AUTH="$(grep -v '^#' "$DEVNET_DIR/node1/auth.token" 2>/dev/null | tr -d '[:space:]')"
else
  echo "ERROR: No auth token. Export DKG_AUTH or start a devnet." >&2
  exit 1
fi

CG_ID="sharing-test-$(date +%s)"
WM_GRAPHS_QUERY=$(sharing_wm_graphs_query "$CG_ID")
NAME='<http://schema.org/name>'; THING="http://schema.org/Thing"
# The title of the imported file doc-alpha, and one triple of the draft draft-beta.
DOC_QUERY="SELECT ?s WHERE { ?s $NAME \"DKG Sharing Test Document\" }"
BETA_QUERY="SELECT ?name WHERE { <urn:sharing:beta1> $NAME ?name }"
SWM="{\"contextGraphId\":\"$CG_ID\",\"view\":\"shared-working-memory\"}"
VM="{\"contextGraphId\":\"$CG_ID\",\"view\":\"verifiable-memory\"}"

echo "============================================================"
echo "DKG V10 Private Project Sharing & WM Isolation Test"
echo "============================================================"
echo ""
echo "  Test CG: $CG_ID"
echo ""

# ── Discover node addresses ──────────────────────────────────────
N1_ADDR=$(get_self_address ${N1_PORT})
N2_ADDR=$(get_self_address ${N2_PORT})
N3_ADDR=$(get_self_address ${N3_PORT})
N4_ADDR=$(get_self_address ${N4_PORT})
N1_PEER=$(get_self_peer_id ${N1_PORT})
echo "  Node 1: $N1_ADDR (peer: $N1_PEER)"
echo "  Node 2: $N2_ADDR"
echo "  Node 3: $N3_ADDR"
echo "  Node 4: $N4_ADDR"
echo ""

#------------------------------------------------------------
echo "=== SECTION 1: Private Project Creation ==="
echo ""

echo "--- 1a: Create private project on Node 1 ---"
CREATE=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/create" \
  -d "{\"id\":\"$CG_ID\",\"name\":\"Sharing Test\",\"description\":\"WM isolation and sharing test\",\"private\":true}")
CREATE_OK=$(json_get "$CREATE" created)
check "Private project created" "$CREATE_OK" "$CG_ID"

echo "--- 1b: Import a markdown file into WM on Node 1 ---"
TMPMD=$(mktemp "$DEVNET_TMPDIR/sharing-test-XXXXXX.md")
cat > "$TMPMD" <<'MDEOF'
# DKG Sharing Test Document

This document tests WM isolation during project sharing.

## Section A
Important knowledge that should remain in Working Memory.

## Section B
More data that must not leak to peers before promotion.

- Fact 1: WM data is private
- Fact 2: Only SWM data is shared
- Fact 3: VM data is verified on-chain
MDEOF

IMPORT1=$(curl -sS --max-time 30 --connect-timeout 5 \
  -H "Authorization: Bearer $AUTH" \
  -F "file=@${TMPMD};type=text/markdown" \
  -F "contextGraphId=$CG_ID" \
  "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/doc-alpha/wm/import-file" 2>&1)
rm -f "$TMPMD"
IMPORT1_URI=$(json_get "$IMPORT1" assertionUri)
IMPORT1_CT=$(json_get "$IMPORT1" extraction.tripleCount)
[[ "$IMPORT1_URI" == did:dkg:* ]] && ok "Imported doc-alpha ($IMPORT1_CT triples)" || fail "Import failed: ${IMPORT1:0:200}"

echo "--- 1c: Create a second WM assertion via API ---"
wm_draft "Created draft-beta with 4 quads" "$N1_PORT" "$CG_ID" draft-beta "
  $(ql 'urn:sharing:beta1' 'http://schema.org/name' 'Beta Entity'), $(q 'urn:sharing:beta1' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING"),
  $(ql 'urn:sharing:beta2' 'http://schema.org/name' 'Beta Entity 2'), $(q 'urn:sharing:beta2' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 4

echo "--- 1d: Verify Node 1 has WM data locally ---"
sleep 1
N1_ASSERT_CT=$(c "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/draft-beta/wm/quads?contextGraphId=$CG_ID" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(len(d.get("quads",d.get("result",[]))))' 2>/dev/null)
devnet_count_at_least "$N1_ASSERT_CT" 4 && ok "Node 1 has $N1_ASSERT_CT quads in WM" || fail "Node 1 WM assertion empty ($N1_ASSERT_CT)"

N1_GRAPH_CT=$(sharing_storage_observe "${N1_PORT}" "SELECT ?g (COUNT(*) AS ?cnt) WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), \"$CG_ID\")) } GROUP BY ?g" g rows) || devnet_observation_abort
echo "  Node 1 has $N1_GRAPH_CT graphs for this CG"
sharing_owner_wm_control "$N1_PORT" "$CG_ID"


#------------------------------------------------------------
echo ""
echo "=== SECTION 2: Join Request Flow (Node 2) ==="
echo ""

echo "--- 2a: Node 2 asks to subscribe without an invitation ---"
sharing_subscribe_refused "Node 2" "$N1_PORT" "$N2_PORT" "$CG_ID" unregistered urn:sharing:

echo "--- 2b: Node 2 sends a signed join request, Node 1 approves it ---"
request_join "Node 2" "$N2_PORT" "$CG_ID"
approve_join "Node 2" "$CG_ID" "$N2_ADDR"

echo "--- 2c: Node 2 subscribes by itself after the approval ---"
N2_SUBSCRIBED=0
for i in $(seq 1 30); do
  N2_SUBSCRIBED=$(sharing_subscriptions "$N2_PORT" "$CG_ID")
  N2_GRAPH_CT=$(sharing_storage_observe "${N2_PORT}" "SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), \"$CG_ID\")) }" g rows) || devnet_observation_abort
  [[ "$N2_SUBSCRIBED" == "1" && "$N2_GRAPH_CT" != "0" ]] && break
  sleep 1
done
[[ "$N2_SUBSCRIBED" == "1" && "$N2_GRAPH_CT" != "0" ]] && ok "Node 2 is subscribed and has $N2_GRAPH_CT graph(s)" \
  || fail "Node 2 after 30s: $N2_SUBSCRIBED subscription(s), $N2_GRAPH_CT graph(s)"

#------------------------------------------------------------
echo ""
echo "=== SECTION 3: WM Isolation — Node 2 Must NOT See WM Data ==="
echo ""

echo "--- 3a: Node 2 has NO working-memory graphs ---"
sharing_storage_absence "Node 2 has 0 working-memory graphs" "${N1_PORT}" "${N2_PORT}" "$WM_GRAPHS_QUERY" g

echo "--- 3b: Node 2 has NO lifecycle entities (memoryLayer/state) ---"
META_GRAPH="did:dkg:context-graph:${CG_ID}/_meta"
sharing_storage_absence "Node 2 has 0 lifecycle entities" "${N1_PORT}" "${N2_PORT}" "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/memoryLayer> ?ml } }" s

echo "--- 3c: Node 2 has NO event entities (prov:Activity) ---"
sharing_storage_absence "Node 2 has 0 assertion event entities" "${N1_PORT}" "${N2_PORT}" "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s a <http://www.w3.org/ns/prov#Activity> . ?s a ?dkgType . FILTER(STRSTARTS(STR(?dkgType), \"http://dkg.io/ontology/Assertion\")) } }" s

echo "--- 3d: Node 2 has NO import metadata (sourceFileHash, extractionMethod) ---"
sharing_storage_absence "Node 2 has 0 import metadata subjects" "${N1_PORT}" "${N2_PORT}" "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/sourceFileHash> ?h } }" s

echo "--- 3e: Node 2 _meta only has CG-level subjects ---"
N2_META_SUBJECTS=$(sharing_storage_observe "${N2_PORT}" "SELECT DISTINCT ?s WHERE { GRAPH <$META_GRAPH> { ?s ?p ?o } } ORDER BY ?s" s bindings) || devnet_observation_abort
N2_SUBJ_LIST=$(echo "$N2_META_SUBJECTS" | python3 -c '
import sys,json
try:
  bindings=json.load(sys.stdin)
  subjects=[b["s"] if isinstance(b["s"],str) else b["s"]["value"] for b in bindings]
  leaked=[s for s in subjects if "/assertion/" in s or "urn:dkg:assertion:" in s]
  print(f"total={len(subjects)},leaked={len(leaked)}")
except: print("ERR")
' 2>/dev/null)
echo "  Node 2 _meta subjects: $N2_SUBJ_LIST"
echo "$N2_SUBJ_LIST" | grep -qE "^total=[1-9][0-9]*,leaked=0$" && ok "Node 2 _meta has no assertion-related subjects" || fail "Node 2 _meta is empty or names assertions: $N2_SUBJ_LIST"

#------------------------------------------------------------
echo ""
echo "=== SECTION 4: Promote to SWM — Data Should Now Sync ==="
echo ""

echo "--- 4a: Promote draft-beta assertion to SWM on Node 1 ---"
swm_share "draft-beta shared" "$N1_PORT" "$CG_ID" draft-beta

echo "--- 4b: Verify SWM data on Node 1 ---"
sharing_expect_count fail "Node 1 read of its share" "Node 1 has the shared data in SWM" "Node 1 SWM has no draft-beta after 15s" \
  "${N1_PORT}" 15 1 "$BETA_QUERY" name rows "$SWM"

echo "--- 4c: Wait for gossip + verify SWM data on Node 2 ---"
SWM_SYNCED=false
sharing_expect_count fail "Node 2 read of SWM data" "Node 2 received promoted SWM data (after {polls} polls)" "Node 2 did not receive SWM data after 15s" \
  "${N2_PORT}" 15 1 "$BETA_QUERY" name rows "$SWM" && SWM_SYNCED=true

echo "--- 4d: Verify both entities synced ---"
if $SWM_SYNCED; then
  N2_BETA2_CT=$(sharing_api_observe "${N2_PORT}" "SELECT ?name WHERE { <urn:sharing:beta2> <http://schema.org/name> ?name }" name rows "$SWM") || devnet_observation_abort
  devnet_count_at_least "$N2_BETA2_CT" 1 && ok "Node 2 has both promoted entities" || fail "Node 2 missing beta2 entity"
fi

echo "--- 4e: doc-alpha (still in WM) must NOT appear on Node 2 ---"
# Current drafts use per-KA numeric _working_memory graphs; legacy drafts
# can still use /assertion/. Neither family may be physically present here.
sharing_storage_absence "doc-alpha (WM) not visible on Node 2" "${N1_PORT}" "${N2_PORT}" "$WM_GRAPHS_QUERY" g

#------------------------------------------------------------
echo ""
echo "=== SECTION 5: Late Joiner (Node 4) — Joins After Promotion ==="
echo ""

echo "--- 5a: Node 4 asks to subscribe without an invitation ---"
sharing_subscribe_refused "Node 4" "$N1_PORT" "$N4_PORT" "$CG_ID" unregistered urn:sharing:

echo "--- 5b: Node 4 sends a signed join request, Node 1 approves it ---"
request_join "Node 4" "$N4_PORT" "$CG_ID"
approve_join "Node 4" "$CG_ID" "$N4_ADDR"

echo "--- 5c: Node 4 receives the data shared before it joined ---"
sharing_expect_count fail "Node 4 read of SWM data" "Node 4 (late joiner) received SWM data (after {polls} polls)" "Node 4 did not receive the earlier SWM data within 60s" \
  "${N4_PORT}" 60 1 "$BETA_QUERY" name rows "$SWM"

echo "--- 5d: Node 4 has NO working-memory data ---"
sharing_storage_absence "Node 4 (late joiner) has 0 working-memory graphs" "${N1_PORT}" "${N4_PORT}" "$WM_GRAPHS_QUERY" g

echo "--- 5e: Node 4 has NO WM lifecycle/event metadata ---"
sharing_storage_absence "Node 4 has 0 WM lifecycle entities" "${N1_PORT}" "${N4_PORT}" "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/state> \"created\" } }" s

# It may hold the lifecycle of shared assets (memoryLayer SWM), never that of the draft doc-alpha.
sharing_storage_absence "Node 4 has 0 WM-layer lifecycle entities" "${N1_PORT}" "${N4_PORT}" "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/memoryLayer> \"WM\" } }" s

#------------------------------------------------------------
echo ""
echo "=== SECTION 6: Multi-Participant WM Isolation ==="
echo ""

echo "--- 6a: Node 2 creates its own WM assertion in the shared project ---"
wm_draft "Node 2 created private WM assertion" "$N2_PORT" "$CG_ID" n2-private-draft "
  $(ql 'urn:sharing:n2secret' 'http://schema.org/name' 'Node2 Secret Data'), $(q 'urn:sharing:n2secret' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2

echo "--- 6b: Node 2 can query its own WM data ---"
sleep 1
N2_OWN=$(c "http://127.0.0.1:${N2_PORT}/api/knowledge-assets/n2-private-draft/wm/quads?contextGraphId=$CG_ID")
N2_OWN_CT=$(echo "$N2_OWN" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(len(d.get("quads",d.get("result",[]))))' 2>/dev/null || echo "0")
devnet_count_at_least "$N2_OWN_CT" 2 && ok "Node 2 sees its own WM data ($N2_OWN_CT quads)" || fail "Node 2 can't see own WM data"

echo "--- 6c: Nodes 1 and 4 do NOT have Node 2's WM data ---"
sleep 3
for port_label in "${N1_PORT}:Node1" "${N4_PORT}:Node4"; do
  sharing_storage_absence "${port_label##*:} has none of Node 2's WM data" "$N2_PORT" "${port_label%%:*}" "SELECT ?g WHERE { GRAPH ?g { <urn:sharing:n2secret> ?p ?o } }" g
done

echo "--- 6d: Node 2 promotes its assertion — should gossip to all ---"
swm_share "Node 2 shared its draft" "$N2_PORT" "$CG_ID" n2-private-draft
N2_SHARED_AT=$(date +%s)

echo "--- 6e: Every member receives Node 2's share, Node 4 too, approved after Node 2 ---"
# The changelog of 10.0.26 promises members each other's contributions "within
# seconds", without an exception for graphs that aren't registered. A minute is
# generous for that and well below the next periodic pass (5 to 15 minutes).
N2SECRET_QUERY="SELECT ?name WHERE { <urn:sharing:n2secret> $NAME ?name }"
N4_HAS_N2=false
sharing_expect_count fail "Node 1 read of Node 2's SWM data" "Node 1 sees Node 2's shared data (after {polls} polls)" "Node 1 has no data of Node 2's share within 60s" \
  "$N1_PORT" 60 1 "$N2SECRET_QUERY" name rows "$SWM"
# Such a graph is the subject here: in one that Node 2 knows from the chain it takes the members from there.
for i in $(seq 1 10); do
  N2_AUTHORITY=$(c "http://127.0.0.1:${N2_PORT}/api/context-graph/$CG_ID/authority")
  [[ "$(json_get "$N2_AUTHORITY" contextGraphId)" == "$CG_ID" ]] && break
  sleep 1
done
check "Node 2 knows the graph, and no id of it on the chain" "$(json_get "$N2_AUTHORITY" contextGraphId) $(json_get "$N2_AUTHORITY" onChainId)" "$CG_ID __NONE__"

# Node 2 asks Node 1 for the member list before it shares. Its first share may still
# miss Node 4: it waits only 1.5 s for the answer, and it can't use the answer while
# it has no usable key of the new member. So it shares again until two shares in a
# row reach Node 4, each within 20 s. A single one proves nothing: Node 4's periodic
# sync can bring it too, but not two that close together. Node 2 asks Node 1 only
# after a pause: 20 times what the last answer took (at most 5 s), 30 s after a
# refusal, 2 minutes after a request that ran into its limit. Section 17 requires
# the first share in any case.
N2_DRAFTS=n2-private-draft
N2_AGAIN_LIMIT_S=240
late_member_gets_share() {
  local i=0 in_a_row=0 status unsettled query="$N2SECRET_QUERY"
  while :; do
    status=0; unsettled=""
    sharing_wait_for_count "$N4_PORT" 20 1 "$query" name rows "$SWM" || status=$?
    if [ "$status" -eq 0 ]; then
      in_a_row=$((in_a_row + 1))
      [ "$i" -gt 0 ] || N4_HAS_N2=true
      echo "  Node 4 has share $((i + 1)) of Node 2 (after $SHARING_WAIT_POLLS polls)"
    else
      in_a_row=0
      [ "$status" -ne 3 ] || unsettled=": Node 4 still can't tell whether it may read the graph"
      echo "  Node 4 has no share $((i + 1)) of Node 2 after 20 polls$unsettled"
    fi
    if [ "$in_a_row" -ge 2 ]; then
      ok "Node 4, approved after Node 2, gets Node 2's shares: two in a row ($((i + 1)) made, $(($(date +%s) - N2_SHARED_AT))s after the first)"
      return
    fi
    # The share that has to confirm the one before is still made after the limit.
    [ "$in_a_row" -eq 1 ] || [ $(($(date +%s) - N2_SHARED_AT)) -lt "$N2_AGAIN_LIMIT_S" ] || break
    i=$((i + 1))
    wm_draft "Node 2 wrote another draft ($i)" "$N2_PORT" "$CG_ID" "n2-again-$i" "$(ql "urn:sharing:n2again-$i" 'http://schema.org/name' 'Node2 Data Again')" 1
    swm_share "Node 2 shared it ($i)" "$N2_PORT" "$CG_ID" "n2-again-$i"
    N2_DRAFTS="$N2_DRAFTS n2-again-$i"
    query="SELECT ?name WHERE { <urn:sharing:n2again-$i> $NAME ?name }"
  done
  fail "Node 4, approved after Node 2, never got two shares of Node 2 in a row ($((i + 1)) made in ${N2_AGAIN_LIMIT_S}s)$unsettled"
}
late_member_gets_share

#------------------------------------------------------------
echo ""
echo "=== SECTION 7: Non-Participant Exclusion ==="
echo ""

echo "--- 7a: Node 3 (not invited) should have no project data ---"
N3_GRAPH_CT=$(sharing_storage_observe "${N3_PORT}" "SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), \"$CG_ID\")) }" g rows) || devnet_observation_abort
check "Node 3 (not invited) has 0 project graphs" "$N3_GRAPH_CT" "0"

echo "--- 7b: Node 3 cannot query project SWM ---"
N3_SWM_CT=$(sharing_api_observe "${N3_PORT}" "$BETA_QUERY" name rows "$SWM") || devnet_observation_abort
check "Node 3 has 0 SWM results" "$N3_SWM_CT" "0"

#------------------------------------------------------------
echo ""
echo "=== SECTION 8: Second Promotion — Incremental Sync ==="
echo ""

echo "--- 8a: Promote doc-alpha from WM to SWM on Node 1 ---"
swm_share "doc-alpha shared" "$N1_PORT" "$CG_ID" doc-alpha

echo "--- 8b: doc-alpha itself becomes visible on Nodes 2 and 4 ---"
for port_label in "${N2_PORT}:Node2" "${N4_PORT}:Node4"; do
  label="${port_label##*:}"
  sharing_expect_count fail "$label read of doc-alpha in SWM" "$label sees the title of doc-alpha in SWM (after {polls} polls)" "$label has no doc-alpha within 60s of its share" \
    "${port_label%%:*}" 60 1 "$DOC_QUERY" s rows "$SWM"
done

echo "--- 8c: Node 3 (not invited) still sees nothing ---"
sharing_excluded_swm "$N3_PORT" "$CG_ID"

#------------------------------------------------------------
echo ""
echo "=== SECTION 9: Lifecycle Metadata Correctness ==="
echo ""

echo "--- 9a: Promoted assertion lifecycle shows SWM layer on Node 1 ---"
N1_PROMOTED_LC=$(sharing_storage_observe "${N1_PORT}" "SELECT ?s ?ml WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/memoryLayer> ?ml . ?s <http://dkg.io/ontology/assertionName> \"draft-beta\" } }" s bindings) || devnet_observation_abort
N1_PLC_ML=$(echo "$N1_PROMOTED_LC" | python3 -c '
import sys,json
try:
  b=json.load(sys.stdin)
  if b:
    ml=b[0]["ml"]
    print((ml if isinstance(ml,str) else ml["value"]).strip("\""))
  else: print("MISSING")
except: print("ERR")
' 2>/dev/null)
check "draft-beta lifecycle shows SWM layer" "$N1_PLC_ML" "SWM"

#------------------------------------------------------------
echo ""
echo "=== SECTION 10: New WM After Promotion — Still Private ==="
echo ""

echo "--- 10a: Create a new WM assertion on Node 1 (post-promotion) ---"
wm_draft "Created post-promo-draft assertion" "$N1_PORT" "$CG_ID" post-promo-draft "
  $(ql 'urn:sharing:postpromo' 'http://schema.org/name' 'Post-Promotion Secret'), $(q 'urn:sharing:postpromo' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2

echo "--- 10b: Verify new WM data stays private after background sync ---"
sleep 5
for port_label in "${N2_PORT}:Node2" "${N4_PORT}:Node4"; do
  sharing_storage_absence "${port_label##*:} has none of the new WM data" "$N1_PORT" "${port_label%%:*}" "SELECT ?g WHERE { GRAPH ?g { <urn:sharing:postpromo> ?p ?o } }" g
done

echo "--- 10c: No new assertion metadata leaked to peers ---"
for port_label in "${N2_PORT}:Node2" "${N4_PORT}:Node4"; do
  port="${port_label%%:*}"
  label="${port_label##*:}"
  sharing_storage_absence "$label has no post-promo-draft metadata" "$N1_PORT" "$port" \
    "SELECT ?s WHERE { GRAPH <$META_GRAPH> { ?s <http://dkg.io/ontology/assertionName> \"post-promo-draft\" } }" s
done

#------------------------------------------------------------
echo ""
echo "=== SECTION 11: Summary Cross-Check ==="
echo ""

echo "--- 11a: Final graph counts per node ---"
for port_label in "${N1_PORT}:Node1(creator)" "${N2_PORT}:Node2(invited)" "${N4_PORT}:Node4(late)" "${N3_PORT}:Node3(excluded)"; do
  port="${port_label%%:*}"
  label="${port_label##*:}"
  GCNT=$(sharing_storage_observe "$port" "SELECT ?g (COUNT(*) AS ?cnt) WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), \"$CG_ID\")) } GROUP BY ?g ORDER BY ?g" g rows) || devnet_observation_abort
  echo "  $label: $GCNT graph(s)"
  if [[ "$label" == *"excluded"* ]]; then
    check "$label has 0 graphs" "$GCNT" "0"
  elif [[ "$label" == *"creator"* ]]; then
    devnet_count_at_least "$GCNT" 3 && ok "$label has $GCNT graphs (WM + SWM + meta)" || fail "$label only has $GCNT graphs"
  else
    devnet_count_at_least "$GCNT" 1 && ok "$label has $GCNT graph(s)" || fail "$label has no graphs"
  fi
done

# The drafts Node 2 shared in 6d and 6e, so that Node 2 holds no working memory of its own in 16d
for draft in $N2_DRAFTS; do
  c -X POST "http://127.0.0.1:${N2_PORT}/api/knowledge-assets/$draft/wm/discard" \
    -d "{\"contextGraphId\":\"$CG_ID\"}" > /dev/null 2>&1
done

#------------------------------------------------------------
echo ""
echo "=== SECTION 13: Second Join Flow — Registered Graph, Nodes 4 and 5 ==="
echo ""

N5_ADDR=$(get_self_address ${N5_PORT})
echo "  Node 5: $N5_ADDR"

echo "--- 13a: Create a second private project on Node 1, registered on chain ---"
CG2_ID="join-flow-test-$(date +%s)"
SWM2="{\"contextGraphId\":\"$CG2_ID\",\"view\":\"shared-working-memory\"}"
SHARED1_QUERY="SELECT ?name WHERE { <urn:join-flow:shared1> $NAME ?name }"
SECRET1_QUERY="SELECT ?g WHERE { GRAPH ?g { <urn:join-flow:secret1> ?p ?o } }"
CREATE2=$(c --max-time 90 -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/create" \
  -d "{\"id\":\"$CG2_ID\",\"name\":\"Join Flow Test\",\"private\":true,\"register\":true}")
check "Second private project created" "$(json_get "$CREATE2" created)" "$CG2_ID"
check "Second private project registered" "$(json_get "$CREATE2" registered)" "true"

echo "--- 13b: Keep one draft in WM, share another ---"
wm_draft "WM draft written" "$N1_PORT" "$CG2_ID" wm-secret "
  $(ql 'urn:join-flow:secret1' 'http://schema.org/name' 'Secret Data'), $(q 'urn:join-flow:secret1' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2
wm_draft "Second draft written" "$N1_PORT" "$CG2_ID" swm-shared "
  $(ql 'urn:join-flow:shared1' 'http://schema.org/name' 'Shared Data'), $(q 'urn:join-flow:shared1' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2
swm_share "Second draft shared" "$N1_PORT" "$CG2_ID" swm-shared

echo "--- 13c: Node 4 asks to subscribe without an invitation ---"
sharing_subscribe_refused "Node 4" "$N1_PORT" "$N4_PORT" "$CG2_ID" registered urn:join-flow:

echo "--- 13d: Node 4 requests to join, Node 1 is notified and approves ---"
request_join "Node 4" "$N4_PORT" "$CG2_ID"
JOIN_NOTIFIED=missing
for i in $(seq 1 30); do
  JOIN_NOTIFIED=$(c "http://127.0.0.1:${N1_PORT}/api/notifications?limit=5" | python3 -c '
import sys,json
def graph(n):
  meta = n.get("meta") or {}
  if isinstance(meta, str):
    try: meta = json.loads(meta)
    except Exception: meta = {}
  return n.get("contextGraphId") or meta.get("contextGraphId")
rows = json.load(sys.stdin).get("notifications",[])
print("found" if any(n.get("type")=="join_request" and graph(n)==sys.argv[1] for n in rows) else "missing")
' "$CG2_ID" 2>/dev/null)
  [[ "$JOIN_NOTIFIED" == "found" ]] && break
  sleep 1
done
check "Join-request notification created on Node 1" "$JOIN_NOTIFIED" "found"
approve_join "Node 4" "$CG2_ID" "$N4_ADDR"

echo "--- 13e: Node 4 receives the shared data, not the draft ---"
sharing_expect_count fail "Node 4 read of SWM data after approval" "Node 4 received SWM data after approval (after {polls} polls)" "Node 4 did not receive SWM data within 90s of its approval" \
  "${N4_PORT}" 90 1 "$SHARED1_QUERY" name rows "$SWM2"
check "Node 4 may subscribe now" "$(sharing_subscribe_answer "$N4_PORT" "$CG2_ID")" "subscribed"
sharing_storage_absence "Node 4 has none of the WM draft" "$N1_PORT" "$N4_PORT" "$SECRET1_QUERY" g
# Scoped: since v10.0.17 an unscoped query is refused on stores without
# all-writer consistency coverage. The raw backend observer below verifies physical absence with an owner control.
sharing_storage_absence "Node 4 has 0 WM-layer lifecycle entries" "${N1_PORT}" "${N4_PORT}" "SELECT ?s WHERE { GRAPH <did:dkg:context-graph:$CG2_ID/_meta> { ?s <http://dkg.io/ontology/memoryLayer> \"WM\" } }" s

echo "--- 13f: Node 5 (edge) joins after Node 4 ---"
request_join "Node 5" "$N5_PORT" "$CG2_ID"
approve_join "Node 5" "$CG2_ID" "$N5_ADDR"
sharing_expect_count fail "Node 5 read of SWM data" "Node 5 received SWM data (after {polls} polls)" "Node 5 (edge) did not receive SWM data within 90s of its approval" \
  "${N5_PORT}" 90 1 "$SHARED1_QUERY" name rows "$SWM2"
sharing_storage_absence "Node 5 has none of the WM draft" "$N1_PORT" "$N5_PORT" "$SECRET1_QUERY" g

echo "--- 13g: Node 5 receives what Node 4, an earlier member, shares now ---"
# The same promise as in 6e, here with the member list on the chain.
wm_draft "Node 4 wrote a draft" "$N4_PORT" "$CG2_ID" n4-share "
  $(ql 'urn:join-flow:fromn4' 'http://schema.org/name' 'From Node 4'), $(q 'urn:join-flow:fromn4' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2
swm_share "Node 4 shared its draft" "$N4_PORT" "$CG2_ID" n4-share
sharing_expect_count fail "Node 5 read of Node 4's SWM data" "Node 5 sees Node 4's shared data (after {polls} polls)" "Node 5, approved after Node 4, has no data of Node 4's share within 60s" \
  "$N5_PORT" 60 1 "SELECT ?name WHERE { <urn:join-flow:fromn4> $NAME ?name }" name rows "$SWM2"

echo "--- 13h: Node 3 (never requested) still excluded ---"
sharing_storage_absence "Node 3 has none of the join-flow data" "$N1_PORT" "$N3_PORT" "SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), \"urn:join-flow:\")) }" s

# Cleanup
c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/wm-secret/wm/discard" \
  -d "{\"contextGraphId\":\"$CG2_ID\"}" > /dev/null 2>&1

#------------------------------------------------------------
echo ""
echo "=== SECTION 14: Promote After Import-File (agentAddress fix) ==="
echo ""

echo "--- 14a: Create project for promote test ---"
CG3_ID="promote-test-$(date +%s)"
SWM3="{\"contextGraphId\":\"$CG3_ID\",\"view\":\"shared-working-memory\"}"
VM3="{\"contextGraphId\":\"$CG3_ID\",\"view\":\"verifiable-memory\"}"
API1_QUERY="SELECT ?name WHERE { <urn:promote-test:api1> $NAME ?name }"
KEPT_QUERY="SELECT ?name WHERE { <urn:promote-test:kept> $NAME ?name }"
CREATE3=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/create" \
  -d "{\"id\":\"$CG3_ID\",\"name\":\"Promote Test\"}")
check "Promote test project created" "$(json_get "$CREATE3" created)" "$CG3_ID"

echo "--- 14b: Import markdown file via import-file ---"
TMPMD2=$(mktemp "$DEVNET_TMPDIR/promote-test-XXXXXX.md")
cat > "$TMPMD2" <<'MDEOF'
# Promote Test Doc
Testing that import-file data can be promoted correctly.
- The import stores data under the wallet address
- The promote must look up the same wallet address, not peerId
MDEOF
IMPORT_PROMO=$(curl -sS --max-time 30 --connect-timeout 5 \
  -H "Authorization: Bearer $AUTH" \
  -F "file=@${TMPMD2};type=text/markdown" \
  -F "contextGraphId=$CG3_ID" \
  "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/promo-doc/wm/import-file" 2>&1)
rm -f "$TMPMD2"
IMPORT_PROMO_URI=$(json_get "$IMPORT_PROMO" assertionUri)
[[ "$IMPORT_PROMO_URI" != "__NONE__" && "$IMPORT_PROMO_URI" != "__ERR__" ]] \
  && ok "Imported promo-doc ($IMPORT_PROMO_URI)" \
  || fail "Import-file failed: ${IMPORT_PROMO:0:200}"

echo "--- 14c: Verify import stored under wallet address, not peerId ---"
echo "$IMPORT_PROMO_URI" | grep -qi "$N1_ADDR" \
  && ok "Assertion URI contains wallet address ($N1_ADDR)" \
  || fail "Assertion URI missing wallet address: $IMPORT_PROMO_URI"

echo "--- 14d: Promote import-file assertion to SWM ---"
sleep 1
swm_share "promo-doc shared, so the wallet address was looked up" "$N1_PORT" "$CG3_ID" promo-doc

echo "--- 14e: Verify promoted data exists in SWM ---"
sharing_expect_count fail "Node 1 read of promo-doc" "The title of promo-doc is in SWM" "SWM has no promo-doc after 15s" \
  "$N1_PORT" 15 1 "SELECT ?s WHERE { ?s $NAME \"Promote Test Doc\" }" s rows "$SWM3"

echo "--- 14f: Write and share two API assertions; only api-draft will be published ---"
wm_draft "api-draft written" "$N1_PORT" "$CG3_ID" api-draft "
  $(ql 'urn:promote-test:api1' 'http://schema.org/name' 'API Written Entity'), $(q 'urn:promote-test:api1' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2
swm_share "api-draft shared" "$N1_PORT" "$CG3_ID" api-draft
wm_draft "kept-draft written" "$N1_PORT" "$CG3_ID" kept-draft "$(ql 'urn:promote-test:kept' 'http://schema.org/name' 'Shared, never published')" 1
swm_share "kept-draft shared" "$N1_PORT" "$CG3_ID" kept-draft
for query in "$API1_QUERY" "$KEPT_QUERY"; do
  sharing_expect_count fail "Node 1 read of SWM before the publish" "SWM holds the shared asset before the publish" "SWM misses a shared asset before the publish: $query" \
    "$N1_PORT" 15 1 "$query" name rows "$SWM3"
done

echo "--- 14g: Promote on node 2 also works (different wallet) ---"
CG4_ID="promote-n2-$(date +%s)"
c -X POST "http://127.0.0.1:${N2_PORT}/api/context-graph/create" \
  -d "{\"id\":\"$CG4_ID\",\"name\":\"Node2 Promote Test\"}" > /dev/null
wm_draft "Node 2 wrote a draft" "$N2_PORT" "$CG4_ID" n2-draft "
  $(ql 'urn:promote-n2:item' 'http://schema.org/name' 'Node2 Entity'), $(q 'urn:promote-n2:item' 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' "$THING")" 2
swm_share "Node 2 shared under its own wallet" "$N2_PORT" "$CG4_ID" n2-draft

#------------------------------------------------------------
echo ""
echo "=== SECTION 15: Publish SWM → Verifiable Memory (VM) ==="
echo ""

echo "--- 15pre: Register promote-test project on-chain ---"
REG_CG3=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/register" \
  -d "{\"id\":\"$CG3_ID\"}")
REG_CG3_OK=$(json_get "$REG_CG3" registered)
if [[ "$REG_CG3_OK" == "$CG3_ID" ]]; then
  ok "Context graph $CG3_ID registered on-chain"
else
  REG_CG3_ERR=$(json_get "$REG_CG3" error)
  if echo "$REG_CG3_ERR" | grep -qi "already"; then
    ok "Context graph $CG3_ID already registered"
  else
    fail "Failed to register CG on-chain: $REG_CG3_ERR"
  fi
fi
sleep 3

echo "--- 15a: Publish named KAs to VM on Node 1 (promote-test project) ---"
PUBLISH_DOC=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/promo-doc/vm/publish" \
  -d "{\"contextGraphId\":\"$CG3_ID\",\"options\":{\"clearAfter\":false}}")
PUBLISH_API=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/api-draft/vm/publish" \
  -d "{\"contextGraphId\":\"$CG3_ID\",\"options\":{\"clearAfter\":false}}")
PUB_STATUS=$(json_get "$PUBLISH_API" status)
PUB_KCID=$(json_get "$PUBLISH_API" kaId)
PUB_TX=$(json_get "$PUBLISH_API" txHash)
DOC_STATUS=$(json_get "$PUBLISH_DOC" status)
echo "  promo-doc status=$DOC_STATUS; api-draft status=$PUB_STATUS kaId=$PUB_KCID txHash=${PUB_TX:0:20}..."
if [[ ( "$DOC_STATUS" == "confirmed" || "$DOC_STATUS" == "finalized" ) && ( "$PUB_STATUS" == "confirmed" || "$PUB_STATUS" == "finalized" ) ]]; then
  ok "Named KAs published to VM (promo-doc + api-draft)"
else
  fail "Named KA publish failed: promo-doc=${PUBLISH_DOC:0:180} api-draft=${PUBLISH_API:0:180}"
fi

echo "--- 15b: The published entity is in VM on Nodes 1, 2 and 3 ---"
# Nodes 2 and 3 have no part in this project: a public graph's VM is for every node.
for port_label in "${N1_PORT}:Node1" "${N2_PORT}:Node2" "${N3_PORT}:Node3"; do
  label="${port_label##*:}"
  sharing_expect_count fail "$label read of VM data" "$label has the published entity in VM (after {polls} polls)" "$label has no published entity in VM after 60s" \
    "${port_label%%:*}" 60 1 "$API1_QUERY" name rows "$VM3"
done

echo "--- 15c: clearAfter=false: the published asset leaves SWM, the unpublished one stays ---"
# A confirmed publish always takes the published triples out of shared memory;
# clearAfter only decides about the shares that were not published.
API1_LEFT=$(sharing_api_observe "${N1_PORT}" "$API1_QUERY" name rows "$SWM3") || devnet_observation_abort
check "The published asset left SWM" "$API1_LEFT" "0"
KEPT_LEFT=$(sharing_api_observe "${N1_PORT}" "$KEPT_QUERY" name rows "$SWM3") || devnet_observation_abort
check "The unpublished asset stayed in SWM" "$KEPT_LEFT" "1"

#------------------------------------------------------------
echo ""
echo "=== SECTION 16: Publish from Private Project (CG1) ==="
echo ""

if ! $N4_HAS_N2; then
  # Only a report: registering CG1 starts a pass that brings missing shares. Section 17 requires it.
  N4_LATE=$(sharing_api_observe "$N4_PORT" "$N2SECRET_QUERY" name rows "$SWM") || devnet_observation_abort
  echo "  $(($(date +%s) - N2_SHARED_AT))s after Node 2's first share, before CG1 is registered, Node 4 has $N4_LATE row(s) of it"
fi

echo "--- 16pre: Register CG1 on-chain ---"
REG_CG1=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/context-graph/register" \
  -d "{\"id\":\"$CG_ID\"}")
REG_CG1_OK=$(json_get "$REG_CG1" registered)
if [[ "$REG_CG1_OK" == "$CG_ID" ]]; then
  ok "CG1 registered on-chain"
else
  REG_CG1_ERR=$(json_get "$REG_CG1" error)
  if echo "$REG_CG1_ERR" | grep -qi "already"; then
    ok "CG1 already registered"
  else
    fail "Failed to register CG1 on-chain: $REG_CG1_ERR"
  fi
fi
sleep 3

echo "--- 16a: Publish CG1 named KAs to VM on Node 1 ---"
PUB_CG1_BETA=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/draft-beta/vm/publish" \
  -d "{\"contextGraphId\":\"$CG_ID\",\"options\":{\"clearAfter\":false}}")
PUB_CG1_DOC=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/doc-alpha/vm/publish" \
  -d "{\"contextGraphId\":\"$CG_ID\",\"options\":{\"clearAfter\":false}}")
PUB_CG1_STATUS=$(json_get "$PUB_CG1_BETA" status)
PUB_CG1_DOC_STATUS=$(json_get "$PUB_CG1_DOC" status)
if [[ ( "$PUB_CG1_STATUS" == "confirmed" || "$PUB_CG1_STATUS" == "finalized" ) && ( "$PUB_CG1_DOC_STATUS" == "confirmed" || "$PUB_CG1_DOC_STATUS" == "finalized" ) ]]; then
  ok "CG1 named KAs published to VM (draft-beta + doc-alpha)"
else
  fail "CG1 named KA publish failed: draft-beta=${PUB_CG1_BETA:0:180} doc-alpha=${PUB_CG1_DOC:0:180}"
fi

echo "--- 16b: Every member has both published assets in VM ---"
for port_label in "${N1_PORT}:Node1" "${N2_PORT}:Node2" "${N4_PORT}:Node4"; do
  label="${port_label##*:}"
  sharing_expect_count fail "$label read of draft-beta in VM" "$label has draft-beta in VM (after {polls} polls)" "$label has no draft-beta in VM after 60s" \
    "${port_label%%:*}" 60 1 "$BETA_QUERY" name rows "$VM"
  sharing_expect_count fail "$label read of doc-alpha in VM" "$label has doc-alpha in VM (after {polls} polls)" "$label has no doc-alpha in VM after 60s" \
    "${port_label%%:*}" 60 1 "$DOC_QUERY" s rows "$VM"
done

echo "--- 16c: Node 3 (excluded from private CG) reads and stores no VM data ---"
# Node 3 is not on CG1's allowlist. Its node refuses the read and answers what
# the count returns over no data: one row of 0, never an answer without rows.
N3_PRIVATE_VM_CT=$(sharing_api_observe "${N3_PORT}" "SELECT (COUNT(*) AS ?cnt) WHERE { ?s ?p ?o }" cnt count "$VM") || devnet_observation_abort
check "Node 3 reads no VM data of private CG1" "$N3_PRIVATE_VM_CT" "0"
# A refused read says nothing about what the node holds, so its store is read too.
sharing_storage_absence "Node 3 stores nothing of the published doc-alpha" "$N1_PORT" "$N3_PORT" "SELECT ?s WHERE { GRAPH ?g { ?s $NAME \"DKG Sharing Test Document\" } }" s
sharing_storage_absence "Node 3 stores nothing of the published draft-beta" "$N1_PORT" "$N3_PORT" \
  "SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), \"urn:sharing:beta\")) }" s

echo "--- 16d: WM data still private after publish ---"
# Node 1 still holds post-promo-draft in WM.
for port_label in "${N2_PORT}:Node2" "${N4_PORT}:Node4" "${N3_PORT}:Node3"; do
  sharing_storage_absence "${port_label##*:} still has 0 WM graphs after publish" "$N1_PORT" "${port_label%%:*}" "$WM_GRAPHS_QUERY" g
done

echo "--- 16e: clearAfter=true also clears the unpublished share ---"
CLEAR_NAME="clear-after-smoke"
CLEAR_QUERY="SELECT ?name WHERE { <urn:promote-test:clear-after> $NAME ?name }"
wm_draft "$CLEAR_NAME written" "$N1_PORT" "$CG3_ID" "$CLEAR_NAME" "$(ql 'urn:promote-test:clear-after' 'http://schema.org/name' 'Clear After Smoke')" 1
swm_share "$CLEAR_NAME shared" "$N1_PORT" "$CG3_ID" "$CLEAR_NAME"
KEPT_BEFORE=$(sharing_api_observe "${N1_PORT}" "$KEPT_QUERY" name rows "$SWM3") || devnet_observation_abort
check "The unpublished asset is in SWM before the publish" "$KEPT_BEFORE" "1"
PUB_CLEAR=$(c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/$CLEAR_NAME/vm/publish" \
  -d "{\"contextGraphId\":\"$CG3_ID\",\"options\":{\"clearAfter\":true}}")
case "$(json_get "$PUB_CLEAR" status)" in
  confirmed|finalized) ok "$CLEAR_NAME published with clearAfter=true" ;;
  *) fail "$CLEAR_NAME publish: ${PUB_CLEAR:0:200}" ;;
esac
SWM_CLEARED_CT=$(sharing_api_observe "${N1_PORT}" "SELECT (COUNT(*) AS ?cnt) WHERE { ?s ?p ?o }" cnt count "$SWM3") || devnet_observation_abort
check "SWM is empty after the publish, the unpublished asset included" "$SWM_CLEARED_CT" "0"

echo "--- 16f: VM still has the published assets after SWM was cleared ---"
for query in "$API1_QUERY" "$CLEAR_QUERY"; do
  sharing_expect_count fail "Node 1 read of VM after the clear" "A published asset is in VM after the clear" "VM misses a published asset 30s after the clear: $query" \
    "$N1_PORT" 30 1 "$query" name rows "$VM3"
done

#------------------------------------------------------------
echo ""
echo "=== SECTION 17: Node 2's First Share Is Not Lost for Node 4 ==="
echo ""

# A share that missed a member comes with its next sync. Every 5 minutes a node
# syncs with the peers it has not synced with for 10 minutes, so that takes 15 at
# most, and one more to store it. The registration in 16pre brings it earlier, so
# this usually finds it at once and waits only when it is missing.
if ! $N4_HAS_N2; then
  N4_SYNC_LEFT_S=$((N2_SHARED_AT + 960 - $(date +%s)))
  [ "$N4_SYNC_LEFT_S" -ge 60 ] || N4_SYNC_LEFT_S=60
  sharing_expect_count fail "Node 4 late read of Node 2's first share" "Node 4 has Node 2's first share by now (after {polls} polls)" "Node 4 never got Node 2's first share: not directly and not with a sync" \
    "$N4_PORT" "$N4_SYNC_LEFT_S" 1 "$N2SECRET_QUERY" name rows "$SWM"
fi

# Cleanup
c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/post-promo-draft/wm/discard" \
  -d "{\"contextGraphId\":\"$CG_ID\"}" > /dev/null 2>&1
c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/promo-doc/wm/discard" \
  -d "{\"contextGraphId\":\"$CG3_ID\"}" > /dev/null 2>&1
c -X POST "http://127.0.0.1:${N1_PORT}/api/knowledge-assets/api-draft/wm/discard" \
  -d "{\"contextGraphId\":\"$CG3_ID\"}" > /dev/null 2>&1
c -X POST "http://127.0.0.1:${N2_PORT}/api/knowledge-assets/n2-draft/wm/discard" \
  -d "{\"contextGraphId\":\"$CG4_ID\"}" > /dev/null 2>&1

#------------------------------------------------------------
echo ""
# Not a warning: the route documents this answer for a node whose read authority
# is still settling, and a read that never got a real answer has stopped the suite.
echo "  Reads asked again after a retryable read-authority 503: $(wc -l < "$SHARING_RETRY_LOG" | tr -d ' ') (API ports: $(sort "$SHARING_RETRY_LOG" | uniq -c | tr -s ' ' | tr '\n' ';'))"

echo "============================================================"
echo "TEST SUMMARY — Private Project Sharing & WM Isolation"
echo "============================================================"
echo "  PASS: $PASS"
echo "  FAIL: $FAIL"
echo "  WARN: $WARN"
echo "  TOTAL: $((PASS + FAIL + WARN))"
echo "============================================================"
echo ""

if [[ "$FAIL" -gt 0 ]]; then
  echo "  Some tests FAILED — see above for details."
  exit 1
else
  echo "  All tests passed (with $WARN warnings)."
fi
