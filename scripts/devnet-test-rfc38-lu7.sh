#!/usr/bin/env bash
#
# OT-RFC-38 / LU-7 — devnet API validation for SWMCatchupRequest.
#
# Two scenarios, both required, each with a curated CG of edge node 5
# (curator) that has node 6's agent as a member, and 10 SWM triples in it.
#
#   1. REGISTERED CG. Node 6 calls POST /api/shared-memory/catchup → node 5
#      serves (its log shows the member's signer with allowed=true) and node 6
#      reads all 10 triples in its own shared memory. Node 1 (a core, no
#      member) gets nothing: it reads the members on chain and refuses by
#      itself, without asking node 5. That is what is checked there.
#
#   2. CG THAT IS NOT REGISTERED. Same for the member. Node 1 finds nothing
#      about the CG on chain, so its request does go out, and node 5 has to
#      refuse it: the request must reach node 5, bring 0 triples, and node 5's
#      log must show the refusal of node 1's agent.
#
# The member may get the triples by live delivery before it asks. That a
# catch-up brings data the node did not have is checked in
# devnet-test-rfc38-late-joiner.sh, and for a PUBLIC CG in
# devnet-test-rfc38-lu10.sh.
#
# Talks ONLY to the daemon HTTP API. Same observability the user has
# from the UI.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-privacy-helpers.sh
source "$SCRIPT_DIR/devnet-privacy-helpers.sh"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE=9201
CURATOR_NODE=5
MEMBER_NODE=6
OUTSIDER_NODE=1   # core node, no member

log()  { echo "[lu7-validate] $*"; }
warn() { echo "[lu7-validate] WARN: $*" >&2; }
fail() { echo "[lu7-validate] FAIL: $*" >&2; exit 1; }

node_dir()    { echo "$DEVNET_DIR/node$1"; }
node_token()  { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()   { echo $((API_PORT_BASE + $1 - 1)); }
node_log()    { echo "$(node_dir "$1")/daemon.log"; }

api_call() {
  local node="$1" method="$2" path="$3" data="${4:-}"
  local port; port=$(node_port "$node")
  local token; token=$(node_token "$node")
  # 240s ceiling — catchup endpoint enforces its own 110s per-peer
  # budget but under heavy gossip load (integration suite) the overall
  # response can take longer. Keep curl wide enough to never preempt
  # the daemon's own bounds.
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
MEMBER_AGENT=$(api_call "$MEMBER_NODE"  GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
OUTSIDER_AGENT=$(api_call "$OUTSIDER_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
CURATOR_PEER=$(api_call "$CURATOR_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).peerId))')

log "Curator:  agent=$CURATOR_AGENT peer=$CURATOR_PEER (node $CURATOR_NODE)"
log "Member:   agent=$MEMBER_AGENT (node $MEMBER_NODE)"
log "Outsider: agent=$OUTSIDER_AGENT (node $OUTSIDER_NODE)"

STAMP=$(date +%s)

# One curated CG: its name, whether it is registered on chain, and who has to
# refuse the outsider. The CG's id, its on-chain id and the triples the member's
# catch-up inserted go to CG, ON_CHAIN and INSERTED.
curated_scenario() {
  local key="$1" register="$2" refuser="$3" created payload written mark answer asked attempt
  CG="${CURATOR_AGENT}/lu7-${key}-${STAMP}"
  log "Curator creates curated CG with member=$MEMBER_AGENT: $CG"
  created=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG", "name": "LU-7 ${key} ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT", "$MEMBER_AGENT"],
  "register": $register }
EOF
)")
  [ "$(parse_json "$created" '.created')" = "$CG" ] || fail "curated CG create failed: $created"
  ON_CHAIN=$(parse_json "$created" '.onChainId')
  [ "$register" = false ] || [ -n "$ON_CHAIN" ] || fail "curated CG was not registered: $created"
  log "✓ curated CG created: onChainId=${ON_CHAIN:-none}"

  # In production the member learns of the CG through the invite flow; here it
  # creates it locally with the same allowlist. It has to come first: a member
  # that does not know the CG rejects the curator's sender key.
  api_call "$MEMBER_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG", "name": "LU-7 ${key} ${STAMP} (member local)",
  "accessPolicy": 1, "publishPolicy": 0,
  "allowedAgents": ["$CURATOR_AGENT", "$MEMBER_AGENT"] }
EOF
)" >/dev/null

  log "Curator writes 10 SWM triples..."
  payload=$(CG="$CG" KEY="$key" STAMP="$STAMP" node -e '
    const { CG, KEY, STAMP } = process.env;
    console.log(JSON.stringify({ contextGraphId: CG, quads: Array.from({ length: 10 }, (_, i) => ({
      subject: `urn:lu7:${KEY}:${STAMP}/secret${i}`, predicate: "http://schema.org/name", object: `"Secret${i}"`, graph: "",
    })) }));
  ')
  written=$(devnet_create_shared_ka "$CURATOR_NODE" "$payload")
  [ "$(parse_json "$written" '.triplesWritten')" = 10 ] || fail "expected 10 triples written: $written"

  # The member's node may still be reading the registration, and then asks nobody.
  mark=$(rfc38_log_mark "$CURATOR_NODE")
  asked=0
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    [ "$attempt" = 1 ] || sleep 5
    answer=$(api_call "$MEMBER_NODE" POST /api/shared-memory/catchup "{\"contextGraphId\":\"$CG\",\"peerId\":\"$CURATOR_PEER\"}")
    log "member catchup response (attempt $attempt): $answer"
    asked=$(parse_json "$answer" '.peersAttempted') || true
    INSERTED=$(parse_json "$answer" '.totalInsertedTriples') || true
    [ "${asked:-0}" -ge 1 ] && [ -z "$(parse_json "$answer" '.results[0].swmError')" ] && break
    asked=0
  done
  [ "$asked" -ge 1 ] || fail "the member's catch-up never completed a request to the curator: $answer"
  rfc38_log_wait "$CURATOR_NODE" "$mark" "sync auth for \"$CG\": .*signer=$MEMBER_AGENT .*allowed=true" \
    || fail "the curator's log has no 'sync auth ... allowed=true' for the member's catch-up of $CG"
  log "✓ curator authorised the member's catch-up"
  rfc38_wait_quads "$MEMBER_NODE" "$CG" "$payload" "the member after its catch-up (inserted: $INSERTED)"

  log "Outsider (node $OUTSIDER_NODE) asks the curator for the same CG..."
  rfc38_outsider_gets_nothing "$refuser" "$OUTSIDER_NODE" "$OUTSIDER_AGENT" "$CG" "$CURATOR_NODE" "$CURATOR_PEER" outsider
}

log ""
log "================================================================"
log "  SCENARIO 1: registered curated CG (member served, outsider's own node refuses)"
log "================================================================"
curated_scenario curated true itself
REG_CG="$CG"; REG_ON_CHAIN="$ON_CHAIN"; REG_INSERTED="$INSERTED"

log ""
log "================================================================"
log "  SCENARIO 2: curated CG that is not registered (member served, curator refuses the outsider)"
log "================================================================"
curated_scenario local false curator

log ""
log "================================================================"
log "  LU-7 devnet API validation: PASS"
log "================================================================"
log "  Registered CG:     $REG_CG (onChainId=$REG_ON_CHAIN)"
log "    member catch-up inserted $REG_INSERTED triple(s), all 10 written ones readable"
log "    outsider: refused by its own node, 0 triples"
log "  Unregistered CG:   $CG"
log "    member catch-up inserted $INSERTED triple(s), all 10 written ones readable"
log "    outsider: refused by the curator, 0 triples"
log "================================================================"
