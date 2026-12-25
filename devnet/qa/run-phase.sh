#!/usr/bin/env bash
# run-phase.sh PHASE: one group of the repository's own devnet suites on a fresh local devnet, on a hosted Linux runner. Trial branch only.
# Results in $OUT/results.txt and at the end of the job's log; one log per suite; the nodes' logs in $OUT/nodes.
set -o pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); OUT=${OUT:-$ROOT/out}; mkdir -p "$OUT"; cd "$ROOT" || exit 2
export DEVNET_RPC_BUDGET=shipped DEVNET_ENABLE_PUBLISHER=1 DEVNET_BLAZEGRAPH_PORT=19999 DEVNET_NODE_READY_TIMEOUT=600 NO_COLOR=1
PHASE=${1:?phase}; BAD=; UP=
note() { echo "$(date -u +%H:%M:%SZ) $*" | tee -a "$OUT/results.txt"; }
# The devnet prints local bearer tokens. They stay out of logs and artifacts.
mask() { sed -E '/[Tt]oken:|[Bb]earer /d'; }
plain() { sed -E 's/\x1b\[[0-9;]*m//g'; }
save_logs() {
  local n b f; for n in .devnet/node[0-9]*; do [ -d "$n" ] || continue; b=${n##*/}; mkdir -p "$OUT/nodes/$b"
    for f in "$n"/daemon.log*; do [ -f "$f" ] && mask < "$f" > "$OUT/nodes/$b/${f##*/}"; done; done
  [ -d .devnet ] && find .devnet -mindepth 2 -maxdepth 6 -type f \( -name 'daemon.log*' -o -name '*.log' \) -not -path '.devnet/node[0-9]*' -not -path '.devnet/hardhat/*' 2>/dev/null | head -80 | while read -r f; do b=${f#.devnet/}; mkdir -p "$OUT/nodes/$(dirname "$b")"; mask < "$f" > "$OUT/nodes/$b"; done
  return 0
}
finish() {
  save_logs; [ -n "$UP" ] && timeout 300 ./scripts/devnet.sh stop 2>&1 | mask > "$OUT/devnet-stop.log"
  note "DONE $PHASE, failed:${BAD:- nothing}"
  { echo "### $PHASE"; echo '```'; tail -120 "$OUT/results.txt"; echo '```'; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  [ -z "$BAD" ]
}
# start_devnet NODES [NAME=VALUE...]
start_devnet() {
  local nodes=$1 i; shift; UP=1
  for i in $(seq 1 40); do timeout 10 docker info > /dev/null 2>&1 && break; sleep 3; done
  # Nodes 5 and 6 use an Oxigraph server of their own when this image is there, as in the release run.
  local img=oxigraph/oxigraph@sha256:7532c1f9aa5f28c0dc6a4243198f7f6144017fab7429bf6c164a89fec9411767
  for i in 1 2 3; do docker pull --quiet "$img" > /dev/null 2>&1 && docker tag "$img" oxigraph/oxigraph:latest && break; sleep $((i * 5)); done
  env "$@" timeout --kill-after=60 2700 ./scripts/devnet.sh start "$nodes" 2>&1 | mask > "$OUT/devnet-start.log"
  [ "${PIPESTATUS[0]}" = 0 ] || { note "the devnet did not start"; tail -25 "$OUT/devnet-start.log"; BAD="$BAD start"; finish; exit 1; }
  grep -q 'nodes 3-4: blazegraph' "$OUT/devnet-start.log" || note "ATTENTION: nodes 3 and 4 run without Blazegraph"
  ! grep -q 'Docker image not found locally' "$OUT/devnet-start.log" || note "ATTENTION: nodes 5 and 6 run without the external Oxigraph"
  note "devnet up with $nodes nodes"
}
SHOW='RESULT|FAIL|XFAIL|XPASS|SKIP|skipped|✗|×|Tests  |Test Files|WARN|AssertionError|Error:|PASS=|passed|INCONCLUSIVE'
# run NAME SECONDS command...
run() {
  local name=$1 s=$2 b rc; shift 2; b=$(date +%s); echo "::group::$name"
  timeout --kill-after=120 "$s" "$@" 2>&1 | mask | plain > "$OUT/$name.log"; rc=${PIPESTATUS[0]}; tail -70 "$OUT/$name.log" | cut -c1-500; echo "::endgroup::"
  [ "$rc" = 0 ] || BAD="$BAD $name"
  note "$name: exit $rc after $(( $(date +%s) - b )) s"; grep -E "$SHOW" "$OUT/$name.log" | tail -25 | cut -c1-400 | sed 's/^/          /' | tee -a "$OUT/results.txt"
}
suite() { local name=$1 s=$2; shift 2; run "$name" "$s" env "$@" pnpm exec vitest run --config "devnet/$name/vitest.config.ts" --reporter=verbose; }
script() { local name=$1 s=$2; shift 2; run "${name%.*}" "$s" env "$@" "./scripts/$name"; }
nodescript() { local name=$1 s=$2; shift 2; run "${name%.*}" "$s" env "$@" node "./scripts/$name"; }
trap 'BAD="$BAD stopped"; finish; exit 143' TERM INT
# "mktemp -d -t name" works on macOS only; Linux wants a pattern. KEEP_MKTEMP=1 leaves the scripts as they are.
# The rfc64 harnesses refuse a changed working tree and use none of these scripts.
[[ -n "${KEEP_MKTEMP:-}" || $PHASE == harness-* || $PHASE == list-*2 ]] || sed -i -E 's/(mktemp -d -t [a-z0-9-]+)\)/\1.XXXXXX)/' scripts/devnet-*.sh
API="DKG_DEVNET_API_URL=http://127.0.0.1:9201 DKG_DEVNET_AUTH_FILE=.devnet/node1/auth.token"
note "$PHASE on $(git log -1 --format=%h), $(nproc) processors"
case $PHASE in
  # Any list of commands: devnet/qa/lists/<phase>.txt. "devnet NODES [NAME=VALUE...]" starts a network (a second one after stopping and cleaning the
  # first), "run NAME SECONDS [NAME=VALUE...] command..." runs one command, everything else after "#" is a remark.
  list-*) while IFS= read -r line <&3; do case $line in ''|'#'*) ;;
      'devnet '*) [ -z "$UP" ] || { timeout 300 ./scripts/devnet.sh stop 2>&1 | mask >> "$OUT/devnet-stop.log"; save_logs; timeout 300 ./scripts/devnet.sh clean > /dev/null 2>&1; }
        # shellcheck disable=SC2086
        start_devnet ${line#devnet };;
      'run '*) # shellcheck disable=SC2086
        set -- ${line#run }; name=$1; s=$2; shift 2; run "$name" "$s" env A=1 "$@";;
      *) note "unknown line: $line"; BAD="$BAD list";; esac; done 3< "devnet/qa/lists/$PHASE.txt";;
  # Browser tests of the dashboard; Playwright starts and stops the four-node network itself. ui-part-N: part N of 7; ui-shell: the mocked-node part;
  # ui-pick-X: the arguments in devnet/qa/lists/ui-pick-X.txt.
  ui-*) UI="pnpm --filter @origintrail-official/dkg-node-ui exec playwright"; run browser-install 600 $UI install chromium --with-deps
    case $PHASE in
      ui-part-*) run "$PHASE" 2400 env CI=true $UI test --shard="${PHASE#ui-part-}/7";;
      ui-local) run ui-local 4200 env CI=true PW_DEVNET_LOCAL=1 $UI test e2e/specs/devnet-local;;
      ui-shell) run shell 1200 env CI=true $UI test --config playwright.shell.config.ts; run pr3236 1200 env CI=true $UI test --config playwright.pr3236.config.ts;;
      # shellcheck disable=SC2046
      *) run "$PHASE" 4200 env CI=true $UI test $(grep -v '^#' "devnet/qa/lists/$PHASE.txt");;
    esac
    for d in playwright-report test-results; do [ -d "packages/node-ui/$d" ] && cp -R "packages/node-ui/$d" "$OUT/"; done;;
  # Vitest suites under devnet/, each on a network of its own.
  suite-agent-provenance) start_devnet 5; suite agent-provenance 2400 A=1;;
  suite-rfc51-publishing-allocation) start_devnet 2; suite rfc51-publishing-allocation 1800 A=1;;
  suite-edge-update-flow) suite edge-update-flow 1800 A=1;;
  suite-mixed-version) git fetch -q --depth 1 origin "refs/tags/${OLD_REF:-v10.2.4}:refs/tags/${OLD_REF:-v10.2.4}"
    start_devnet 6 "DEVNET_VERSION_LAYOUT=all:current,edges:${OLD_REF:-v10.2.4}"; suite mixed-version 2400 A=1;;
  suite-snapshot-finalized-cleanup) start_devnet 6 DEVNET_SNAPSHOT_GC_FINALIZED_CLEANUP=1 DEVNET_SNAPSHOT_GC_FINALIZED_RETENTION_MS=30000 DEVNET_SNAPSHOT_GC_INTERVAL_MS=2000; suite snapshot-finalized-cleanup 1800 A=1;;
  suite-storage-ack-store-outage) start_devnet 6; suite storage-ack-store-outage 2400 DEVNET_REQUIRE_STORE_OUTAGE=1;;
  suite-swm-host-store-durability) start_devnet 6; suite swm-host-store-durability 2400 SWM_HOST_KILL_CYCLES=5;;
  suite-v10-rs-wallet-rotation) start_devnet 6; suite v10-rs-wallet-rotation 2700 DKG_REQUIRE_RS_ROTATION=1 DKG_RS_ROT_WINDOW=900000;;
  suite-*) start_devnet 6; suite "${PHASE#suite-}" 5400 A=1;;
  # The suites written for one change each, on one network, in the order of devnet/suites.json.
  pr-suites) start_devnet 6; for s in pr1386-term-canon pr1388-okf-integration pr1366-pca-deposit-waiver pr1369-folded-private-ack pr1387-bulk-register-agents pr1384-preserve-agents-on-transfer pr1370-admin-op-wallet; do suite $s 1800 A=1; done;;
  ka-suites) start_devnet 6; for s in core-peers-features ka-lifecycle-cli pr1385-subgraph-rs; do suite $s 2400 A=1; done;;
  # Scripts that no other script and no release run starts.
  script-devnet-test) start_devnet 6; script devnet-test.sh 5400 A=1;;
  scripts-small-1) start_devnet 6; script devnet-test-agents-meta-bounded.sh 900 A=1; nodescript devnet-test-memory-search.mjs 900 $API; nodescript devnet-test-shared-memory-metadata.mjs 900 $API; script devnet-test-cg-registration-deposit.sh 900 A=1; script devnet-test-issue-1567-global-cli-rollback.sh 900 A=1;;
  scripts-small-2) start_devnet 6; script devnet-test-issue-1561-rpc-throttle-retry.sh 1200 A=1; script devnet-test-issue-1573-publish-fundability.sh 1200 A=1; script devnet-test-issue-1576-publisher-readiness.sh 1200 A=1; script devnet-test-issue-1562-receipt-timeout.sh 1200 A=1;;
  scripts-small-3) start_devnet 6; script devnet-test-issue-1579-outbox-backoff.sh 1200 A=1; script devnet-test-issue-1580-bounded-outbox-drain.sh 1200 A=1; script devnet-test-issue-1577-ack-outbox-ownership.sh 1200 A=1; script devnet-test-curator-ack-gate.sh 1200 A=1;;
  scripts-store) start_devnet 6; script devnet-test-managed-oxigraph-caller-abort.sh 1500 A=1; script devnet-test-store-outage.sh 1800 A=1;;
  scripts-broken) start_devnet 6; script devnet-test-seal-decouple.sh 1500 A=1; script devnet-test-issue-1585-named-ka-swm.sh 2400 A=1; script devnet-test-swm-recovery.sh 1500 A=1;;
  script-relay-flap-guard) start_devnet 6; script devnet-test-relay-flap-guard.sh 1800 RFG_WAIT_SECONDS=300;;
  script-swm-late-joiner-subgraph) start_devnet 6; script devnet-test-swm-late-joiner-subgraph.sh 1800 A=1;;
  script-private-cg-membership-recovery) start_devnet 6; script devnet-test-private-cg-membership-recovery.sh 5400 A=1;;
  script-rfc39-curated-random-sampling) start_devnet 6; script devnet-test-rfc39-curated-random-sampling.sh 2400 A=1;;
  script-rfc39-comprehensive) start_devnet 6; script devnet-test-rfc39-comprehensive.sh 5400 A=1;;
  script-rs-validation) UP=1; script devnet-rs-validation.sh 5400 BOOTSTRAP=1 NUM_NODES=3 NUM_CORE_NODES=2;;
  script-rc12-release-validation) start_devnet 6; script devnet-rc12-release-validation.sh 16000 TARGET_KAS=60;;
  script-epcis-smoke) UP=1; script epcis-smoke-test.sh 5400 A=1;;
  script-soak) start_devnet 6; script devnet-soak.sh 5400 SOAK_SECONDS=1800;;
  script-read-graphs-build) git fetch -q --depth 1 origin "refs/tags/v10.2.4:refs/tags/v10.2.4"; start_devnet 6; script devnet-read-graphs-build-run.sh 19800 SKIP_SOAK=1;;
  # Harnesses that start their own agent processes.
  harness-m0-public-baseline) run m0-public-baseline 3600 pnpm test:m0:rfc64-public-baseline;;
  harness-gate0-persistence) run gate0-persistence 3600 pnpm run test:gate0:rfc64-persistence-lifecycle:generate:only; run gate0-persistence-verify 900 pnpm run test:gate0:rfc64-persistence-lifecycle:verify;;
  harness-gate1-public-open) run gate1-public-open 3600 pnpm test:gate1:rfc64-public-open-harness;;
  harness-gate2-multi-asset) run gate2-multi-asset 3600 pnpm test:gate2:rfc64-multi-asset-harness;;
  harness-m1-public-swm) run m1-public-swm 3600 pnpm test:m1:rfc64-public-swm-parity;;
  harness-m1-private-swm) run m1-private-swm 3600 pnpm test:m1:rfc64-private-swm-recovery;;
  harness-m2-private-swm-vm) run m2-private-swm-vm 3600 pnpm test:m2:rfc64-private-swm-vm-recovery;;
  harness-m3-provider-failover) run m3-provider-failover 3600 pnpm test:m3:rfc64-private-provider-failover;;
  *) note "unknown phase $PHASE"; BAD=" unknown";;
esac
finish
