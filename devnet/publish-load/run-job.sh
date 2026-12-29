#!/usr/bin/env bash
# run-job.sh: one machine of a run ($JOB, from plan.mjs): starts its network, runs the load, and leaves the values in $NETWORK_OUT/result and the masked logs in
# $NETWORK_OUT/logs. Raw output stays in $NETWORK_WORK, which is never uploaded.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); LIVE=$ROOT/devnet/publish-load; cd "$ROOT" || exit 2
: "${JOB:?}" "${NETWORK_WORK:?}" "${NETWORK_OUT:?}"; mkdir -p "$NETWORK_WORK" "$NETWORK_OUT/result" "$NETWORK_OUT/logs"
job() { node -p "JSON.parse(process.env.JOB)$1"; }
NAME=$(job .name) VERSION=$(job .version) SLOW=$(job .slow) SLOTS=$(job .slots) PARALLEL=$(job .parallel) BAD=
masked() { node scripts/devnet-network-job.mjs mask; }
note() { echo "$(date -u +%H:%M:%SZ) $*"; }
save() {
  trap - TERM INT
  bash "$LIVE/store-delay.sh" off
  node "$LIVE/save-job.mjs" || echo "::warning::the logs could not be saved"
  if [ -f .devnet/config.json ] || [ -d .devnet/node1 ]; then timeout 300 ./scripts/devnet.sh stop > "$NETWORK_WORK/devnet-stop.log" 2>&1; fi
}
trap 'BAD="$BAD stopped"; save; exit 143' TERM INT

# The build that this machine runs has the change, or has it not.
POLICY=packages/storage/dist/store-dispatch-policy.js
case $VERSION in
  new) [ -f "$POLICY" ] && grep -q StoreDispatchPolicy packages/storage/dist/store-priority-scheduler.js ;;
  old) [ ! -f "$POLICY" ] && ! grep -q StoreDispatchPolicy packages/storage/dist/store-priority-scheduler.js ;;
esac || { echo "::error::the storage package is not the one of \"$VERSION\""; exit 1; }
[ "$SLOTS" = 0 ] || export DKG_STORE_MAX_CONCURRENT=$SLOTS
# As many confirmations asked for at once, and as many wallets, as assets are published at once.
export NUM_OP_WALLETS=8 DEVNET_EXTRA_CONFIG='"storageAck": { "maxConcurrentCollections": '"$PARALLEL"' },'

note "$NAME on $(nproc) processors, store slots: ${DKG_STORE_MAX_CONCURRENT:-as shipped}"
if ! ./scripts/devnet-network-job.sh start; then save; exit 1; fi
echo "::group::load"
timeout --kill-after=60 3600 node "$LIVE/load.mjs" run --out "$NETWORK_WORK/load" --slow-ms "$SLOW" --parallel "$PARALLEL" > "$NETWORK_WORK/load.log" 2>&1 || BAD="$BAD load"
tail -40 "$NETWORK_WORK/load.log" | cut -c1-600 | masked; echo "::endgroup::"
node "$LIVE/load.mjs" numbers --out "$NETWORK_WORK/load" > "$NETWORK_WORK/numbers.json" 2> "$NETWORK_WORK/numbers.log" && node -e '
  const { readFileSync, writeFileSync } = require("node:fs"), [file, out, name, bad] = process.argv.slice(1);
  writeFileSync(out, JSON.stringify({ name, job: JSON.parse(process.env.JOB), failed: bad.trim().split(/\s+/).filter(Boolean), ...JSON.parse(readFileSync(file, "utf8")) }));
' "$NETWORK_WORK/numbers.json" "$NETWORK_OUT/result/$NAME.json" "$NAME" "$BAD" || { BAD="$BAD numbers"; tail -5 "$NETWORK_WORK/numbers.log" | masked; }
save
note "DONE $NAME, failed:${BAD:- nothing}"
[ -z "$BAD" ]
