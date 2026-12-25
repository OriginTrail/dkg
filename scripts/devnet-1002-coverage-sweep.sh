#!/usr/bin/env bash
#
# DKG 10.0.2 coverage sweep (long-running): the PR-coverage suites again and again
# on one running devnet, to find those that fail now and then (proof timing, two
# writers of one copy, shared-memory convergence).
#
# 1. One pass of the suites under `prCoverage` in devnet/suites.json, and
#    v10-end-to-end.
# 2. The same suites in a loop until TARGET_SECONDS are over, with a pass rate per
#    suite. The devnet's health is checked before each round: when it can't be
#    reached, the loop ends instead of running on a dead devnet.
#
# It doesn't start devnet-comprehensive.sh, which restarts nodes and takes about four
# hours: run that on a devnet of its own.
#
# Sequential. pr1386-term-canon compares two backends, so nodes 3-4 need Blazegraph
# (start Docker before `devnet.sh start 6`).
#
# Env: TARGET_SECONDS (default 14400=4h) · STABILITY_SUITES (override list)
set -u

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$REPO_ROOT"
TS=$(date -u +'%Y%m%dT%H%M%SZ')
RESULTS="${RESULTS_DIR:-$REPO_ROOT/.devnet/1002-sweep/$TS}"; mkdir -p "$RESULTS"
ln -sfn "$RESULTS" "$(dirname "$RESULTS")/latest" 2>/dev/null || true
SUMMARY="$RESULTS/summary.log"; START=$(date +%s)
TARGET_SECONDS="${TARGET_SECONDS:-14400}"

# Suite list is single-sourced in devnet/suites.json (guarded against drift by
# devnet/_bootstrap/suite-manifest.test.ts). Read the PR-coverage set from there.
SUITES_JSON="$REPO_ROOT/devnet/suites.json"
NEW_SUITES=($(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).prCoverage.join(' '))" "$SUITES_JSON" 2>/dev/null))
[ "${#NEW_SUITES[@]}" -gt 0 ] || { echo "FATAL: could not read prCoverage from $SUITES_JSON (need node in PATH)"; exit 2; }
STABILITY_SUITES="${STABILITY_SUITES:-${NEW_SUITES[*]} v10-end-to-end}"

log() { echo "[1002-sweep $(date -u +'%H:%M:%S')] $*" | tee -a "$SUMMARY"; }
elapsed() { echo $(( $(date +%s) - START )); }

# devnet health: all 6 node APIs + hardhat reachable. Returns 0 healthy / 1 not.
# BLIP-TOLERANT: a single probe can transiently ECONNRESET / time out on a busy
# node without the devnet being dead (observed: a healthy devnet tripped a naive
# single-probe check). Retry the whole check up to 3× with a 5s gap before
# declaring the devnet down — real death stays down across retries; a blip clears.
_probe_once() {
  curl -sf --max-time 5 http://127.0.0.1:8545 -X POST -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' >/dev/null 2>&1 || return 1
  local n code
  for n in 1 2 3 4 5 6; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:920$n/api/status" 2>/dev/null || echo 000)
    [ "$code" = "200" ] || return 1
  done
  return 0
}
healthy() {
  local i
  for i in 1 2 3; do
    _probe_once && return 0
    [ "$i" -lt 3 ] && sleep 5
  done
  return 1
}

TALLY_NAMES=(); TALLY_PASS=(); TALLY_FAIL=(); TALLY_SKIP=()
tally() { # $1=name $2=pass|fail|skip
  local i found=-1
  for i in "${!TALLY_NAMES[@]}"; do [ "${TALLY_NAMES[$i]}" = "$1" ] && found=$i; done
  if [ "$found" -lt 0 ]; then TALLY_NAMES+=("$1"); TALLY_PASS+=(0); TALLY_FAIL+=(0); TALLY_SKIP+=(0); found=$(( ${#TALLY_NAMES[@]} - 1 )); fi
  case "$2" in
    pass) TALLY_PASS[$found]=$(( ${TALLY_PASS[$found]} + 1 ));;
    skip) TALLY_SKIP[$found]=$(( ${TALLY_SKIP[$found]} + 1 ));;
    *)    TALLY_FAIL[$found]=$(( ${TALLY_FAIL[$found]} + 1 ));;
  esac
}

# Run one suite. Echoes pass|fail|skip. A run that ends well but only skipped tests
# is 'skip' (some existing suites skip when a precondition is absent).
run_suite() { # $1=suiteDir $2=logTag
  local dir="$1" tag="$2" rc logf="$RESULTS/${2}.log"
  [ -f "devnet/$dir/vitest.config.ts" ] || { echo skip; return; }
  # Without colours, which would stand between the words that we look for below.
  NO_COLOR=1 pnpm vitest run --config "devnet/$dir/vitest.config.ts" > "$logf" 2>&1; rc=$?
  # vitest exits 0 when it skipped everything, so a pass needs a test that ran.
  # When a beforeAll fails it also reports the tests as skipped, with a non-zero exit.
  if [ $rc -ne 0 ]; then echo fail; return; fi
  if grep -qE "Tests +([0-9]+ [a-z ]+\| )*[0-9]+ passed" "$logf"; then echo pass; return; fi
  if grep -qE "Tests +[0-9]+ skipped" "$logf"; then echo skip; return; fi
  echo fail
}

# ── Pre-flight ────────────────────────────────────────────────────
log "10.0.2 sweep. target=${TARGET_SECONDS}s results=$RESULTS"
# Fail fast if the suite manifest drifted from disk/pnpm-workspace/package.json —
# else NEW_SUITES (read from suites.json) could silently under-test.
if ! pnpm vitest run --config devnet/_bootstrap/vitest.manifest.config.ts > "$RESULTS/manifest-guard.log" 2>&1; then
  log "FATAL: suite manifest drift — see $RESULTS/manifest-guard.log (run 'pnpm test:devnet:manifest')"; exit 2
fi
log "suite manifest consistent ($( echo "${NEW_SUITES[*]}" | wc -w | tr -d ' ') PR-coverage suites)."
if ! healthy; then log "FATAL: devnet not healthy at start — restart it first"; exit 2; fi
log "devnet healthy (6 nodes + hardhat)."

# ── Phase 1: baseline one pass ────────────────────────────────────
log "═══ PHASE 1: baseline one pass (${STABILITY_SUITES}) ═══"
for s in $STABILITY_SUITES; do r=$(run_suite "$s" "P1-$s"); log "  $(printf '%-6s' "$r") $s"; tally "$s" "$r"; done

# ── Phase 2: health-guarded stability loop ────────────────────────
log "═══ PHASE 2: stability loop until ${TARGET_SECONDS}s elapsed (health-guarded) ═══"
ROUND=0; ABORTED=0
while [ "$(elapsed)" -lt "$TARGET_SECONDS" ]; do
  if ! healthy; then
    log "⚠ DEVNET UNHEALTHY before round $((ROUND+1)) — ABORTING stability loop (elapsed $(elapsed)s). Not looping on a dead devnet."
    ABORTED=1; break
  fi
  ROUND=$(( ROUND + 1 ))
  log "── round $ROUND (elapsed $(elapsed)s / ${TARGET_SECONDS}s) ──"
  for s in $STABILITY_SUITES; do
    [ "$(elapsed)" -lt "$TARGET_SECONDS" ] || break
    r=$(run_suite "$s" "P2-r${ROUND}-$s")
    [ "$r" = "pass" ] || log "    $r $s (round $ROUND)"
    tally "$s" "$r"
  done
done
[ "$ABORTED" = "0" ] && log "PHASE 2 done: $ROUND rounds."

# ── Aggregate + exit code ─────────────────────────────────────────
# Exit non-zero so callers/CI can gate on this sweep (otReviewAgent #1397):
#   0 = all pass (skips allowed) · 1 = one or more suites FAILED ·
#   2 = health-guarded loop aborted (infra).
TOTAL_FAILS=0; TOTAL_SKIPS=0
log "═══ PASS-RATES ($ROUND stability rounds + 1 baseline) ═══"
for i in "${!TALLY_NAMES[@]}"; do
  p=${TALLY_PASS[$i]}; f=${TALLY_FAIL[$i]}; k=${TALLY_SKIP[$i]}; tot=$(( p + f + k ))
  TOTAL_FAILS=$(( TOTAL_FAILS + f )); TOTAL_SKIPS=$(( TOTAL_SKIPS + k ))
  log "  $(printf '%-38s' "${TALLY_NAMES[$i]}") ${p}/${tot} pass$( [ "$f" -gt 0 ] && echo "  ⚠ ${f} FAIL" )$( [ "$k" -gt 0 ] && echo "  (${k} skip)" )"
done
log "TOTAL elapsed $(elapsed)s. aborted=$ABORTED. suite-failures=$TOTAL_FAILS. Results: $RESULTS"
log "10.0.2 coverage sweep complete."
if [ "$TOTAL_FAILS" -gt 0 ]; then log "EXIT 1 — $TOTAL_FAILS suite failure(s)."; exit 1; fi
if [ "$ABORTED" != "0" ]; then log "EXIT 2 — health-guarded loop aborted (infra), no suite failures."; exit 2; fi
if [ "$TOTAL_SKIPS" -gt 0 ]; then log "EXIT 0 — no failures, but $TOTAL_SKIPS suite run(s) SKIPPED and checked nothing."; else log "EXIT 0 — all pass."; fi
exit 0
