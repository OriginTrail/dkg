#!/usr/bin/env bash
#
# OT-RFC-38 — CROSS-CG ISOLATION test.
#
# Validates that two curated CGs on the same node + same SWM
# substrate are cryptographically AND authorizationally isolated:
#
#   • CG-A: curator=N5, members=[N5, N6]  (N6 is a member)
#   • CG-B: curator=N5, members=[N5]      (N6 is NOT a member)
#
# Both CGs publish private content. Then we assert:
#
#   1. Member of CG-A (N6) reads CG-A's content in its own copy.
#   2. Member of CG-A (N6) does NOT see CG-B's content in its local
#      SPARQL view of CG-B's SWM graph (no chain key for CG-B).
#   3. Member of CG-A (N6) attempting an explicit catchup against
#      CG-B is DENIED by the curator's auth gate: the request reaches
#      the curator, its log says allowed=false for N6's agent, and
#      zero triples land. (Neither CG is registered on chain; N6
#      would not even ask for a registered one.)
#   4. CG-B's content is not in N6's store either. The same query
#      finds it in the curator's store, and CG-A's in N6's store.
#
# This is the privacy floor for the substrate-decoupling design:
# even though CG-A members are subscribed to the same SWM topic on
# the same node as CG-B's content (because both share the
# curator's node), the member must NOT be able to read CG-B.
#
# Re-runnable: timestamp-suffixed CG ids.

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

log()  { echo "[xcg] $*"; }
warn() { echo "[xcg] WARN: $*" >&2; }
fail() { echo "[xcg] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[xcg] === $1 ==="; }

node_dir()   { echo "$DEVNET_DIR/node$1"; }
node_token() { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()  { echo $((API_PORT_BASE + $1 - 1)); }
node_log()   { echo "$(node_dir "$1")/daemon.log"; }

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
MEMBER_AGENT=$(api_call "$MEMBER_NODE"   GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
CURATOR_PEER=$(api_call "$CURATOR_NODE"  GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')

STAMP=$(date +%s)
CG_A="${CURATOR_AGENT}/xcg-A-${STAMP}"   # N6 is a member
CG_B="${CURATOR_AGENT}/xcg-B-${STAMP}"   # N6 is NOT a member
# Of this run only, so that a search in a store finds nothing older.
SECRET_A="shared-secret-A-${STAMP}"
SECRET_B="curator-only-secret-B-${STAMP}"

log "Curator:    $CURATOR_AGENT  (peer=$CURATOR_PEER, node $CURATOR_NODE)"
log "Member-A:   $MEMBER_AGENT  (node $MEMBER_NODE) — member of CG-A only"
log "CG-A:       $CG_A  (members: curator + member-A)"
log "CG-B:       $CG_B  (members: curator only)"

rfc38_connect_member "$MEMBER_NODE" "$CURATOR_NODE"

# ===========================================================================
act "1. Curator creates BOTH CGs; member pre-creates CG-A locally"
# ===========================================================================
CREATE_A=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_A", "name": "xcg A ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT", "$MEMBER_AGENT"],
  "register": false }
EOF
)")
log "create A: $CREATE_A"

CREATE_B=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_B", "name": "xcg B ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT"],
  "register": false }
EOF
)")
log "create B: $CREATE_B"

# Member pre-creates CG-A so the curator's sender-key handshake can
# complete with it (mirrors invite-accept).
api_call "$MEMBER_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_A", "name": "xcg A ${STAMP} (member local)",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT", "$MEMBER_AGENT"] }
EOF
)" >/dev/null || true
sleep 2

# ===========================================================================
act "2. Curator writes private content to BOTH CGs"
# ===========================================================================
log "Writing to CG-A..."
PAYLOAD_A=$(cat <<EOF
{ "contextGraphId": "$CG_A",
  "quads": [
    { "subject": "urn:xcg:${STAMP}/A/secret", "predicate": "http://schema.org/value", "object": "\"$SECRET_A\"", "graph": "" }
  ] }
EOF
)
WRITE_A=$(devnet_create_shared_ka "$CURATOR_NODE" "$PAYLOAD_A")
log "write A: $WRITE_A"
[ "$(parse_json "$WRITE_A" '.triplesWritten')" = "1" ] || fail "CG-A write failed: $WRITE_A"

log "Writing to CG-B..."
WRITE_B=$(devnet_create_shared_ka "$CURATOR_NODE" "$(cat <<EOF
{ "contextGraphId": "$CG_B",
  "quads": [
    { "subject": "urn:xcg:${STAMP}/B/secret", "predicate": "http://schema.org/value", "object": "\"$SECRET_B\"", "graph": "" }
  ] }
EOF
)")
log "write B: $WRITE_B"
[ "$(parse_json "$WRITE_B" '.triplesWritten')" = "1" ] || fail "CG-B write failed: $WRITE_B"

# ===========================================================================
act "3. Member of CG-A reads CG-A's content"
# ===========================================================================
rfc38_wait_quads "$MEMBER_NODE" "$CG_A" "$PAYLOAD_A" "member-A"

# ===========================================================================
act "4. ISOLATION CHECK 1: Member of CG-A does NOT see CG-B in local SWM"
# ===========================================================================
# Only the object is read, and every row must have one: a row without it could hide the value.
rfc38_swm_read "$MEMBER_NODE" "$CG_B" "SELECT ?o WHERE { ?s ?p ?o }" o
B_BINDINGS=$RFC38_ROW_COUNT
# If there are ANY bindings here, none may hold the value the curator wrote.
if grep -qF "$SECRET_B" <<<"$RFC38_ROWS"; then
  fail "PRIVACY LEAK: member-A can see CG-B's plaintext secret ($B_BINDINGS bindings)"
elif [ "$B_BINDINGS" = "0" ]; then
  log "✓ member-A's local SWM view of CG-B is empty (no decryption possible without key)"
else
  log "✓ $B_BINDINGS unrelated bindings present (auto-injected metadata, not CG-B's plaintext)"
fi

# ===========================================================================
act "5. ISOLATION CHECK 2: Member-A catchup against CG-B is DENIED"
# ===========================================================================
# Member pre-creates CG-B locally with themselves in the local
# allowlist so the local canUseSharedMemoryForContextGraph check
# passes and the request actually goes over the wire to the curator.
# The curator's canonical meta-graph has ONLY the curator in CG-B's
# allowlist → the curator's responder must reject.
rfc38_outsider_gets_nothing curator "$MEMBER_NODE" "$MEMBER_AGENT" "$CG_B" "$CURATOR_NODE" "$CURATOR_PEER" member-A

# ===========================================================================
act "6. ISOLATION CHECK 3: CG-B's content is not in member-A's store"
# ===========================================================================
# Read in the stores themselves. The store of member-A has to show CG-A's value
# first: this way of looking does see what the node holds.
rfc38_store_rows "$MEMBER_NODE" "?s ?p \"$SECRET_A\""
[ "$RFC38_STORE_ROWS" -ge 1 ] || fail "control: the store of member-A does not show CG-A's value, which member-A reads"
rfc38_only_member_stores "$CURATOR_NODE" "$MEMBER_NODE" "$SECRET_B" "CG-B's value"

# ===========================================================================
act "7. POSITIVE CONTROL: curator can still decrypt + verify CG-B"
# ===========================================================================
rfc38_swm_read "$CURATOR_NODE" "$CG_B" "SELECT ?o WHERE { <urn:xcg:${STAMP}/B/secret> <http://schema.org/value> ?o }" o
if grep -qF "$SECRET_B" <<<"$RFC38_ROWS"; then
  log "✓ curator can still decrypt CG-B (positive control)"
else
  fail "regression: curator cannot decrypt its OWN CG-B"
fi

log ""
log "================================================================"
log "  RFC-38 CROSS-CG ISOLATION test: PASS"
log "================================================================"
log "  CG-A:           $CG_A  (member-A is in allowlist)"
log "  CG-B:           $CG_B  (member-A NOT in allowlist)"
log "  Member-A view of CG-A:    its value ✓"
log "  Member-A view of CG-B:    ${B_BINDINGS} binding(s), without its value; not in the store either ✓"
log "  Member-A catchup of CG-B: 0 triples (refused by the curator) ✓"
log "  Curator view of CG-B:     contains plaintext (positive control) ✓"
log "================================================================"
