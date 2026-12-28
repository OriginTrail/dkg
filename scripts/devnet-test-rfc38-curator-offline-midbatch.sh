#!/usr/bin/env bash
#
# OT-RFC-38 LU-6 C2 — CURATOR-OFFLINE MID-BATCH test.
#
# Validates the resilience contract spelled out in RFC §1.3 (publish
# resilience): once the curator has gossiped a batch's SWM envelopes
# to the cores, the publish-to-VM step does NOT require the curator
# to stay online — any other member (with publishPolicy=open) OR
# the cores' opaque-host catchup substrate keeps the path forward.
#
# This devnet harness narrows that to the most operationally useful
# slice: M1 writes and shares a named KA while the curator is online,
# then the curator goes offline. We then assert:
#
#   (a) The members still hold the batch, and a node that is not a member
#       gets nothing of it, before and after the publish, even when it keeps
#       a member list of its own that names it: the graph's members are
#       those on the chain.
#   (b) For an OPEN publishPolicy CG, a non-curator member can call
#       /api/knowledge-assets/<name>/vm/publish to finish the path to VM without
#       the curator coming back online.
#
# Test phases:
#
#   1. Curator (N5) creates an OPEN publishPolicy curated CG with
#      [curator, M1=N6, M2=N4] in the allowlist; all three pre-create.
#      (curated access policy + open publish policy: only allowlisted
#      members can read/write, but ANY of them can publish to VM.)
#   2. M1 writes 4 triples through the named KA lifecycle. Both members
#      + the core network catch up so the ciphertext is on their disks.
#   3. Curator's daemon is stopped (simulating offline).
#   4. M1 + M2 confirm they still have the 4 triples (no regression);
#      N1, not a member, asks for the batch and gets none of it.
#   5. M1 (non-curator) calls /api/knowledge-assets/<name>/vm/publish. Must
#      succeed: status=confirmed + a txHash. N1 asks again and still has
#      none of the batch.
#   6. Outsider (N1) fetches the on-chain KC and verifies the
#      merkleRoot decodes; this proves the publish landed without
#      the curator's continued participation.
#   7. Curator's daemon is restarted to leave the devnet in a usable
#      state for the next test run.
#
# Re-runnable: timestamp-suffixed CG id.
#
# Notes:
#   - The curator-only publishPolicy variant is the FAILURE case: a
#     non-curator publish would correctly bounce with 403. We don't
#     test that here (covered by the existing publisher unit tests);
#     this script validates the OPEN-policy resilience contract.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=devnet-publish-helpers.sh
source "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-observation-helpers.sh
source "$SCRIPT_DIR/devnet-observation-helpers.sh"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE=9201
CURATOR_NODE=5
M1_NODE=6
M2_NODE=4
OUTSIDER_NODE=1

log()  { echo "[com] $*"; }
warn() { echo "[com] WARN: $*" >&2; }
fail() { echo "[com] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[com] === $1 ==="; }

node_dir()   { echo "$DEVNET_DIR/node$1"; }
node_token() { tail -1 "$(node_dir "$1")/auth.token" 2>/dev/null | tr -d '\r\n'; }
node_port()  { echo $((API_PORT_BASE + $1 - 1)); }
node_pidfile() { echo "$(node_dir "$1")/daemon.pid"; }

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

# Codex PR #622 R3: cleanup must run on BOTH the happy path AND any
# failure after the curator is SIGTERMed; otherwise `set -e` exits
# immediately and leaves the devnet with a missing node 5.
# Register the trap once we know which node to restart. The cleanup
# only fires AFTER we've actually stopped the curator (CURATOR_STOPPED=1).
#
# Codex PR #622 follow-up: `devnet.sh restart-node` returns after
# SPAWNING the daemon, not after it's healthy. Without a readiness
# wait here, a CI runner that chains another devnet scenario
# immediately after this one would inherit a half-started devnet
# (port still opening, auth.token not yet written, etc.). Poll
# `/api/status` for up to 60s after restart so the trap leaves the
# devnet usable, not just respawned.
CURATOR_STOPPED=0
wait_for_curator_ready() {
  local port; port=$(node_port "$CURATOR_NODE")
  for _ in $(seq 1 60); do
    if curl -sf --max-time 2 "http://127.0.0.1:${port}/api/status" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}
restart_curator_if_stopped() {
  if [ "$CURATOR_STOPPED" -eq 1 ]; then
    local devnet_sh="$REPO_ROOT/scripts/devnet.sh"
    if [ -x "$devnet_sh" ]; then
      log "trap: restarting curator (node $CURATOR_NODE) so the devnet stays usable…"
      "$devnet_sh" restart-node "$CURATOR_NODE" >/dev/null 2>&1 || warn "trap: devnet.sh restart-node returned non-zero — please restart node $CURATOR_NODE manually"
      if wait_for_curator_ready; then
        log "trap: curator (node $CURATOR_NODE) is healthy again — devnet usable"
      else
        warn "trap: curator (node $CURATOR_NODE) did NOT become healthy within 60s — please verify manually"
      fi
    fi
  fi
}
trap restart_curator_if_stopped EXIT

CURATOR_AGENT=$(api_call "$CURATOR_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
M1_AGENT=$(api_call "$M1_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
M2_AGENT=$(api_call "$M2_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')

STAMP=$(date +%s)
CG_ID="${CURATOR_AGENT}/com-${STAMP}"

log "Curator: $CURATOR_AGENT (node $CURATOR_NODE) [will go offline mid-test]"
log "M1:      $M1_AGENT (node $M1_NODE)"
log "M2:      $M2_AGENT (node $M2_NODE)"
log "CG:      $CG_ID (publishPolicy=open)"

# ===========================================================================
act "1. All three parties pre-create the CG with publishPolicy=open"
# ===========================================================================
ALLOWED='["'"$CURATOR_AGENT"'", "'"$M1_AGENT"'", "'"$M2_AGENT"'"]'

CREATE_CUR=$(api_call "$CURATOR_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_ID", "name": "curator-offline ${STAMP}",
  "accessPolicy": 1, "publishPolicy": 1,
  "allowedAgents": $ALLOWED,
  "register": true }
EOF
)")
ON_CHAIN_ID=$(parse_json "$CREATE_CUR" '.onChainId')
[ -n "$ON_CHAIN_ID" ] || fail "create+register failed: $CREATE_CUR"
log "✓ curated, open-publish CG onChainId=$ON_CHAIN_ID"

for n in "$M1_NODE" "$M2_NODE"; do
  api_call "$n" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_ID", "name": "curator-offline ${STAMP} (member)",
  "accessPolicy": 1, "publishPolicy": 1, "allowedAgents": $ALLOWED }
EOF
)" >/dev/null || true
done

# Codex PR #622 follow-up: don't just `sleep 3` and hope. The
# non-curator publish in phase 5 requires M1 to know the CG's
# `onChainId` (otherwise the publish bounces with "Context graph
# ... is not registered on-chain"). Gossip latency for the
# `ContextGraphCreated` event can exceed 3s, so wait explicitly
# for M1's local store to agree with the curator's on-chain id
# before SIGTERMing the curator. We use the standard listing
# endpoint and grep — keeps this self-contained (no new daemon
# surface required).
# Wait until M1's local CG view reports the on-chain id (set via gossip
# of ContextGraphCreated). Tuned to 60s (was 30s pre-rc.12) so a slower
# devnet boot doesn't false-fail before the chain event reaches M1.
#
# IMPORTANT: there is no `GET /api/context-graph/<id>` route — daemons
# expose `/api/context-graph/list`, which returns every CG the node knows
# about with onChainId populated for the registered ones. Pre-fix this
# helper polled the non-existent per-id GET endpoint, got a 404 every
# iteration, and reliably false-failed on every run (the 30s vs 60s
# debate was a red herring — neither value would have helped).
ONCHAIN_WAIT_S="${RFC38_M1_ONCHAIN_WAIT_S:-60}"
wait_for_m1_onchain_id() {
  for _ in $(seq 1 "$ONCHAIN_WAIT_S"); do
    local resp on_chain
    resp=$(api_call "$M1_NODE" GET /api/context-graph/list 2>/dev/null || echo "")
    on_chain=$(printf '%s' "$resp" | CG_ID="$CG_ID" node -e '
      let d = "";
      process.stdin.on("data", c => { d += c; });
      process.stdin.on("end", () => {
        try {
          const j = JSON.parse(d);
          const id = process.env.CG_ID;
          const list = Array.isArray(j.contextGraphs) ? j.contextGraphs : [];
          const hit = list.find(cg => cg && (cg.id === id || cg.uri === "did:dkg:context-graph:" + id));
          const oc = hit && hit.onChainId;
          if (oc != null && String(oc) !== "" && String(oc) !== "0") {
            console.log(String(oc));
          }
        } catch {}
      });
    ' 2>/dev/null || echo "")
    if [ -n "$on_chain" ]; then
      log "✓ M1 sees onChainId=$on_chain — safe to take curator offline"
      return 0
    fi
    sleep 1
  done
  return 1
}
if ! wait_for_m1_onchain_id; then
  fail "M1 never observed an onChainId for $CG_ID within ${ONCHAIN_WAIT_S}s — non-curator publish in phase 5 would fail with 'CG not registered on-chain' before the offline contract could be tested."
fi

# ===========================================================================
act "2. M1 creates, seals, and shares 4 triples; members catch up"
# ===========================================================================
PAYLOAD=$(STAMP="$STAMP" CG_ID="$CG_ID" node -e '
  const stamp = process.env.STAMP;
  const cgId = process.env.CG_ID;
  const quads = [];
  for (const tag of ["one","two","three","four"]) {
    const entity = "urn:com:" + stamp + "/" + tag;
    quads.push({ subject: entity, predicate: "http://schema.org/name", object: "\""+tag+"\"", graph: "" });
  }
  console.log(JSON.stringify({ contextGraphId: cgId, quads }));
')
WRITE_RESP=$(devnet_create_shared_ka "$M1_NODE" "$PAYLOAD")
[ "$(parse_json "$WRITE_RESP" '.triplesWritten')" = "4" ] || fail "write expected 4 triples: $WRITE_RESP"
log "✓ M1 wrote 4 triples through the named KA lifecycle"
sleep 5

# Codex PR #622 R-list: /api/shared-memory/list isn't a daemon route.
# Use /api/query SPARQL COUNT against the _shared_memory graph
# suffix — actually measures local SWM state.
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

count_triples() {
  local node="$1"
  api_call "$node" POST /api/shared-memory/catchup "$(cat <<EOF
{ "contextGraphId": "$CG_ID" }
EOF
)" >/dev/null 2>&1 || true
  sleep 1
  local q; q=$(api_call "$node" POST /api/query "$(cat <<EOF
{ "contextGraphId": "$CG_ID", "graphSuffix": "_shared_memory",
  "sparql": "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://schema.org/name> ?o }" }
EOF
)")
  sparql_count "$q"
}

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
  fail "$who never reached ≥$target triples (last count: \"$result\") — pre-offline catchup is broken; can't validate the resilience contract."
}

log "Waiting for M1 + M2 to catch up the 4-triple batch (precondition for the offline test)…"
M1_BEFORE=$(wait_for_count_at_least "$M1_NODE" "M1" 4)
M2_BEFORE=$(wait_for_count_at_least "$M2_NODE" "M2" 4)
log "✓ pre-offline: M1=$M1_BEFORE  M2=$M2_BEFORE"

# ===========================================================================
act "3. Curator goes offline (SIGTERM the daemon)"
# ===========================================================================
PIDFILE=$(node_pidfile "$CURATOR_NODE")
if [ ! -f "$PIDFILE" ]; then
  fail "curator pidfile $PIDFILE missing — devnet startup didn't write one?"
fi
CURATOR_PID=$(tr -d '[:space:]' < "$PIDFILE")
log "Stopping curator pid=$CURATOR_PID …"
kill -TERM "$CURATOR_PID" 2>/dev/null || warn "SIGTERM returned non-zero (process may already be gone)"
CURATOR_STOPPED=1  # trap will restart on exit (success or failure)

# Codex PR #622 R1: hard-fail if the curator never actually goes
# offline. Previously the loop just fell through after 20s and the
# script kept running — turning phase 5 into a false positive
# because the publish was no longer happening with the curator
# actually offline.
DOWN=0
for _ in $(seq 1 30); do
  if ! lsof -ti tcp:"$(node_port "$CURATOR_NODE")" >/dev/null 2>&1 && ! kill -0 "$CURATOR_PID" 2>/dev/null; then
    DOWN=1
    log "✓ curator port released + pid $CURATOR_PID gone — daemon offline"
    break
  fi
  sleep 1
done
[ "$DOWN" -eq 1 ] || fail "curator daemon refused to shut down within 30s — can't validate offline resilience with the curator still running"

# ===========================================================================
act "4. Members confirm they still hold the 4 triples (no regression)"
# ===========================================================================
M1_OFFLINE=$(count_triples "$M1_NODE")
M2_OFFLINE=$(count_triples "$M2_NODE")
log "While curator offline: M1=$M1_OFFLINE  M2=$M2_OFFLINE"
[ -n "$M1_OFFLINE" ] || fail "M1 SPARQL read failed while curator offline"
[ -n "$M2_OFFLINE" ] || fail "M2 SPARQL read failed while curator offline"
[ "$M1_OFFLINE" -ge 4 ] || fail "REGRESSION: M1 lost triples after curator went offline (count=$M1_OFFLINE)"
[ "$M2_OFFLINE" -ge 4 ] || fail "REGRESSION: M2 lost triples after curator went offline (count=$M2_OFFLINE)"

# ===========================================================================
act "4b. A node that is not a member gets nothing of the batch"
# ===========================================================================
OUTSIDER_AGENT=$(api_call "$OUTSIDER_NODE" GET /api/agent/identity | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).agentAddress))')
ALLOWED_LOCAL='["'"$CURATOR_AGENT"'", "'"$M1_AGENT"'", "'"$M2_AGENT"'", "'"$OUTSIDER_AGENT"'"]'
log "Not a member: $OUTSIDER_AGENT (node $OUTSIDER_NODE)"
# Its own node keeps this record; it doesn't make the node a member.
CREATE_LOCAL=$(api_call "$OUTSIDER_NODE" POST /api/context-graph/create "$(cat <<EOF
{ "id": "$CG_ID", "name": "curator-offline ${STAMP} (not a member)",
  "accessPolicy": 1, "publishPolicy": 1, "allowedAgents": $ALLOWED_LOCAL }
EOF
)")
[ "$(parse_json "$CREATE_LOCAL" '.created' || true)" = "$CG_ID" ] \
  || fail "node $OUTSIDER_NODE did not keep its own member list, so asking with one is untested: $CREATE_LOCAL"
stored_batch_rows() {
  devnet_storage_query "$DEVNET_DIR" "$(node_port "$1")" \
    "SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), \"urn:com:${STAMP}/\")) }" s rows \
    || fail "node $1's store gave no valid answer"
}
# Node 1 asks all its peers for the batch until five requests were answered,
# then its store is read. M1's store shows that this look finds the batch.
outsider_asks_and_has_none() {
  local stage="$1" answered=0 answer="" member_rows outsider_rows
  for _ in $(seq 1 15); do
    answer=$(api_call "$OUTSIDER_NODE" POST /api/shared-memory/catchup "{\"contextGraphId\":\"$CG_ID\"}") || answer="no answer"
    if printf '%s' "$answer" | jq -e '.error == null and (.peersAttempted | type) == "number"' >/dev/null 2>&1; then
      answered=$((answered + 1))
    fi
    [ "$answered" -lt 5 ] || break
    sleep 1
  done
  [ "$answered" -eq 5 ] || fail "$stage: only $answered of 15 requests of node $OUTSIDER_NODE were answered, the last: $answer"
  member_rows=$(stored_batch_rows "$M1_NODE")
  [ "$member_rows" -ge 4 ] || fail "$stage: M1's store shows $member_rows rows of the batch, expected 4: this look can't prove an absence"
  outsider_rows=$(stored_batch_rows "$OUTSIDER_NODE")
  [ "$outsider_rows" -eq 0 ] || fail "$stage: node $OUTSIDER_NODE is not a member and stores $outsider_rows rows of the batch"
  log "✓ $stage: M1 stores $member_rows rows of the batch, node $OUTSIDER_NODE none after $answered answered requests"
}
outsider_asks_and_has_none "before the publish"

# ===========================================================================
act "5. M1 (non-curator) publishes to VM with the curator still offline"
# ===========================================================================
# One publish per triple; the helper fails unless each of the four is confirmed.
PUB_RESP=$(devnet_publish_swm_all_roots "$M1_NODE" "$CG_ID" false) || fail "one of the publishes did not confirm"
log "M1 publish response: $PUB_RESP"
STATUS=$(parse_json "$PUB_RESP" '.status')
TX=$(parse_json    "$PUB_RESP" '.txHash')
KC=$(parse_json    "$PUB_RESP" '.kaId')
if [ "$STATUS" != "confirmed" ] || [ -z "$TX" ]; then
  fail "non-curator publish did NOT confirm on-chain (status=$STATUS, tx=$TX) — open-publishPolicy resilience contract BROKEN"
fi
PUBLISHED=$(devnet_publish_root_count)
[ "$PUBLISHED" = 4 ] || fail "M1 published $PUBLISHED assets, expected 4"
log "✓ M1 published all 4 assets to VM without curator, the last: kaId=$KC tx=$TX"
outsider_asks_and_has_none "after the publish"

# ===========================================================================
act "6. Outsider verifies the published KC's merkleRoot exists on chain"
# ===========================================================================
KC_META=$(api_call "$OUTSIDER_NODE" GET "/api/kc/$KC")
MERKLE_ROOT=$(parse_json "$KC_META" '.merkleRoot')
if ! [[ "$MERKLE_ROOT" =~ ^0x[0-9a-fA-F]{64}$ ]]; then
  fail "outsider couldn't fetch KC merkleRoot — landing wasn't durable (got: $KC_META)"
fi
log "✓ outsider observed merkleRoot=$MERKLE_ROOT for kc=$KC"

# Phase 7 (restart curator) intentionally removed: the EXIT trap
# at the top of the script handles cleanup on BOTH success and
# failure, so the explicit restart-on-success step here was
# redundant and didn't cover failure exits.

log ""
log "================================================================"
log "  RFC-38 LU-6 C2 (curator-offline mid-batch): PASS"
log "================================================================"
log "  Curated CG:    $CG_ID  (onChainId=$ON_CHAIN_ID, publishPolicy=open)"
log "  Triples in:    4 (M1-written named KA, gossiped to members)"
log "  Curator:       SIGTERMed before publish"
log "  M1 published:  kaId=$KC tx=$TX merkleRoot=$MERKLE_ROOT"
log "  Outsider:      observed merkleRoot on chain, stores nothing of the batch"
log "================================================================"
