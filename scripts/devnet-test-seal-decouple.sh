#!/usr/bin/env bash
#
# #1241 / issue #1116 — context-graph-INDEPENDENT author seal: devnet proof.
#
# Closes the coverage gap flagged for rc19: NONE of the headline #1116 behaviors
# were exercised on a real multi-node fleet (the existing suites hardcode a
# PRE-registered CG, so they never hit the new paths). This drives them against
# a fleet, asserting the HTTP contract directly:
#
#   A. NEVER-REGISTERED CG, full lifecycle: create(local) -> write -> finalize(seal)
#      -> share(seals by default) -> /vm/publish AUTO-REGISTERS and mints.
#      The seal is produced off-chain BEFORE any on-chain registration; publish
#      confirming on a CG that was never `register`-ed is the auto-register proof
#      (without #1241 this returns 400 "not registered on-chain").
#   B. skipSeal:true share is refused (400 UNSEALED_SHARE_UNSUPPORTED): an asset
#      is sealed before it is shared. The refusal moves nothing: the draft keeps
#      its triple and shared memory has none of it.
#   C. finalize layer:"swm" (sealing in shared memory) is refused (409
#      LEGACY_KA_READ_ONLY), and the draft refused in B then seals, shares and
#      publishes the supported way, WITHOUT delete-and-recreate.
#
# Requires a running devnet (./scripts/devnet.sh start 6). Creates its OWN fresh
# CG each run; does NOT mutate global chain params, so it is safe alongside the
# other suites. Self-contained (bash 3.2).
#
# Standalone MANUAL proof — run directly; intentionally NOT wired into
# devnet-comprehensive.sh / _devnet-full-sweep.sh (these gap proofs are kept out
# of the shared orchestrated run; see PR #1244).
#   Run:  ./scripts/devnet-test-seal-decouple.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
TMPDIR="${TMPDIR:-/tmp}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
NODE="${NODE:-1}"
STAMP="$(node -e 'process.stdout.write(String(Date.now()))')"

PASS=0; FAIL=0
log()  { echo "[seal-decouple] $*"; }
ok()   { echo "[seal-decouple]   PASS: $*"; PASS=$((PASS+1)); }
bad()  { echo "[seal-decouple]   FAIL: $*" >&2; FAIL=$((FAIL+1)); }
act()  { echo; echo "[seal-decouple] === $* ==="; }

# Shared node auth / HTTP / JSON helpers: node_token, node_port, api, code_of,
# body_of, field. Keep this suite's 180s api timeout (publish/finalize can be slow).
# shellcheck disable=SC2034  # consumed by api() inside the sourced devnet-lib.sh
DKG_API_MAXTIME=180
. "$REPO_ROOT/scripts/devnet-lib.sh" || { echo "[seal-decouple] FATAL: cannot source devnet-lib.sh" >&2; exit 2; }
# req_ok <label> <node> <METHOD> <path> [body] — api + assert HTTP 200, else bad()
# with the failing operation's label/body (so a broken setup step surfaces HERE,
# not later as a misleading share/finalize failure). req_created is the same for
# a create, which answers 201.
req_status() {
  local want="$1" label="$2"; shift 2
  local R; R=$(api "$@")
  if [ "$(code_of "$R")" != "$want" ]; then bad "$label failed (HTTP $(code_of "$R")): $(body_of "$R")"; return 1; fi
  return 0
}
req_ok()      { req_status 200 "$@"; }
req_created() { req_status 201 "$@"; }

# preflight
curl -sf --max-time 5 -H "Authorization: Bearer $(node_token "$NODE")" \
  "http://127.0.0.1:$(node_port "$NODE")/api/status" >/dev/null \
  || { echo "[seal-decouple] FATAL: node $NODE not reachable — run ./scripts/devnet.sh start 6" >&2; exit 2; }

CG="cgfree-$STAMP"             # deliberately NEVER registered on-chain
SUBJ="urn:seal-dc:$STAMP"

# ============================================================================
act "A. never-registered CG: create -> write -> finalize(seal) -> share -> vm/publish AUTO-REGISTERS"
# ============================================================================
NAME_A="seal-dc-a-$STAMP"

# A0: create the CG LOCALLY only (no on-chain register step — that is the point)
R=$(api "$NODE" POST /api/context-graph/create "{\"id\":\"$CG\",\"name\":\"seal-decouple $STAMP\"}")
[ "$(code_of "$R")" = "200" ] || { bad "local CG create failed (HTTP $(code_of "$R")): $(body_of "$R")"; }

# A1: create the WM assertion
R=$(api "$NODE" POST /api/knowledge-assets "{\"contextGraphId\":\"$CG\",\"name\":\"$NAME_A\"}")
AURI=$(field "$(body_of "$R")" assertionUri)
[ -n "$AURI" ] && ok "WM assertion created on never-registered CG ($AURI)" || bad "create failed (HTTP $(code_of "$R")): $(body_of "$R")"

# A2: write a triple
WB="{\"contextGraphId\":\"$CG\",\"quads\":[{\"subject\":\"$SUBJ\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"seal-decouple A $STAMP\\\"\",\"graph\":\"\"}]}"
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_A/wm/write" "$WB")
[ "$(code_of "$R")" = "200" ] && ok "WM write succeeded" || bad "WM write failed (HTTP $(code_of "$R")): $(body_of "$R")"

# A3: finalize (SEAL) — must succeed off-chain on an UNREGISTERED CG (the #1116 core)
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_A/wm/finalize" "{\"contextGraphId\":\"$CG\"}")
if [ "$(code_of "$R")" = "200" ]; then ok "finalize SEALED the draft on an unregistered CG (CG-independent seal)"
else bad "finalize failed on unregistered CG (HTTP $(code_of "$R")): $(body_of "$R")"; fi

# A4: full share — seals by default; expect sealed=true, publishReady=true
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_A/swm/share" "{\"contextGraphId\":\"$CG\"}")
SEALED=$(field "$(body_of "$R")" sealed); READY=$(field "$(body_of "$R")" publishReady)
[ "$SEALED" = "true" ] && ok "share seals-by-default (sealed=true, publishReady=$READY)" \
  || bad "share did not seal by default (sealed=$SEALED HTTP $(code_of "$R")): $(body_of "$R")"

# A5: vm/publish — must AUTO-REGISTER the never-registered CG then mint
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_A/vm/publish" "{\"contextGraphId\":\"$CG\"}")
PCODE=$(code_of "$R"); PSTATUS=$(field "$(body_of "$R")" status); KAID=$(field "$(body_of "$R")" kaId)
if [ "$PCODE" = "200" ] && { [ "$PSTATUS" = "confirmed" ] || [ "$PSTATUS" = "finalized" ]; }; then
  ok "vm/publish AUTO-REGISTERED + minted on the never-registered CG (status=$PSTATUS kaId=$KAID)"
elif grep -qi 'not registered' <<<"$(body_of "$R")"; then
  bad "vm/publish did NOT auto-register (regression): $(body_of "$R")"
else
  bad "vm/publish failed (HTTP $PCODE status=$PSTATUS): $(body_of "$R")"
fi

# draft_count <name> -> triples in the KA's WM draft ("" when the read fails).
draft_count() {
  local R; R=$(api "$NODE" GET "/api/knowledge-assets/$1/wm/quads?contextGraphId=$CG")
  [ "$(code_of "$R")" = "200" ] && field "$(body_of "$R")" count
}
# swm_has <subject> -> "true"/"false" from shared memory ("" when it can't be read).
# On a busy node the graph's own creator may not read its shared memory for some
# seconds after the graph was registered. /api/query answers that with no rows,
# as if nothing was there; /api/query/bounded says so, and is asked again for
# two minutes.
swm_has() {
  local R until=$((SECONDS + 120))
  while :; do
    R=$(api "$NODE" POST /api/query/bounded "{\"version\":1,\"contextGraphId\":\"$CG\",\"view\":\"shared-working-memory\",\"maxRows\":10,\"timeoutMs\":2000,\"sparql\":\"SELECT ?o WHERE { <$1> ?p ?o }\"}")
    case "$(code_of "$R")" in
      200) break ;;
      403|503) [ "$SECONDS" -lt "$until" ] && sleep 2 && continue ;;
    esac
    log "shared memory of $CG can't be read (HTTP $(code_of "$R")): $(body_of "$R")" >&2
    return 0
  done
  node -e 'const b=JSON.parse(process.argv[1])?.result?.bindings;if(Array.isArray(b))process.stdout.write(String(b.length>0))' "$(body_of "$R")"
}

# ============================================================================
act "B. skipSeal:true share is REFUSED and moves nothing"
# ============================================================================
NAME_B="seal-dc-b-$STAMP"
SUBJ_B="urn:seal-dc-b:$STAMP"
req_created "B-setup create" "$NODE" POST /api/knowledge-assets "{\"contextGraphId\":\"$CG\",\"name\":\"$NAME_B\"}"
req_ok "B-setup write" "$NODE" POST "/api/knowledge-assets/$NAME_B/wm/write" \
  "{\"contextGraphId\":\"$CG\",\"quads\":[{\"subject\":\"$SUBJ_B\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"unsealed $STAMP\\\"\",\"graph\":\"\"}]}"
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/swm/share" "{\"contextGraphId\":\"$CG\",\"skipSeal\":true}")
ECODE_B=$(field "$(body_of "$R")" code)
if [ "$(code_of "$R")" = "400" ] && [ "$ECODE_B" = "UNSEALED_SHARE_UNSUPPORTED" ]; then
  ok "skipSeal:true share refused (400 $ECODE_B)"
else
  bad "skipSeal:true share not refused (HTTP $(code_of "$R"); want 400 UNSEALED_SHARE_UNSUPPORTED): $(body_of "$R")"
fi
# strict-boolean guard: a string "true" must 400
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/swm/share" "{\"contextGraphId\":\"$CG\",\"skipSeal\":\"true\"}")
[ "$(code_of "$R")" = "400" ] && ok "non-boolean skipSeal rejected with 400" \
  || bad "non-boolean skipSeal not rejected (HTTP $(code_of "$R")): $(body_of "$R")"
# Neither refusal may have touched the asset.
DRAFT_B=$(draft_count "$NAME_B")
[ "$DRAFT_B" = "1" ] && ok "the refused asset keeps its draft (1 triple)" \
  || bad "the refused asset's draft changed (triples='$DRAFT_B', want 1)"
SHARED_B=$(swm_has "$SUBJ_B")
[ "$SHARED_B" = "false" ] && ok "nothing of the refused asset is in shared memory" \
  || bad "shared memory check after the refusal (found='$SHARED_B', want false)"

# ============================================================================
act "C. finalize layer=swm is REFUSED; the same draft seals, shares and publishes"
# ============================================================================
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/wm/finalize" "{\"contextGraphId\":\"$CG\",\"layer\":\"swm\"}")
ECODE_C=$(field "$(body_of "$R")" code)
if [ "$(code_of "$R")" = "409" ] && [ "$ECODE_C" = "LEGACY_KA_READ_ONLY" ]; then
  ok "finalize layer=swm refused (409 $ECODE_C)"
else
  bad "finalize layer=swm not refused (HTTP $(code_of "$R"); want 409 LEGACY_KA_READ_ONLY): $(body_of "$R")"
fi
# invalid layer must 400
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/wm/finalize" "{\"contextGraphId\":\"$CG\",\"layer\":\"bogus\"}")
[ "$(code_of "$R")" = "400" ] && ok "invalid finalize layer rejected with 400" \
  || bad "invalid finalize layer not rejected (HTTP $(code_of "$R"))"
req_ok "C finalize" "$NODE" POST "/api/knowledge-assets/$NAME_B/wm/finalize" "{\"contextGraphId\":\"$CG\"}" \
  && ok "the refused draft SEALED in working memory"
# An explicit skipSeal:false (older clients send it) is still accepted.
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/swm/share" "{\"contextGraphId\":\"$CG\",\"skipSeal\":false}")
SEALED_C=$(field "$(body_of "$R")" sealed); READY_C=$(field "$(body_of "$R")" publishReady)
[ "$SEALED_C" = "true" ] && [ "$READY_C" = "true" ] && ok "sealed share with skipSeal:false (sealed=true, publishReady=true)" \
  || bad "sealed share failed (sealed=$SEALED_C publishReady=$READY_C HTTP $(code_of "$R")): $(body_of "$R")"
SHARED_C=$(swm_has "$SUBJ_B")
[ "$SHARED_C" = "true" ] && ok "the shared asset is now in shared memory" \
  || bad "shared memory check after the share (found='$SHARED_C', want true)"
R=$(api "$NODE" POST "/api/knowledge-assets/$NAME_B/vm/publish" "{\"contextGraphId\":\"$CG\"}")
PS2=$(field "$(body_of "$R")" status)
{ [ "$PS2" = "confirmed" ] || [ "$PS2" = "finalized" ]; } && ok "the once-refused asset then published (status=$PS2)" \
  || bad "the once-refused asset failed to publish (HTTP $(code_of "$R") status=$PS2): $(body_of "$R")"

# ============================================================================
echo
log "──────── SUMMARY ────────"
log "PASS=$PASS  FAIL=$FAIL  (CG=$CG)"
[ "$FAIL" -eq 0 ] && { log "ALL SEAL-DECOUPLE CHECKS PASSED"; exit 0; } || { log "SOME CHECKS FAILED"; exit 1; }
