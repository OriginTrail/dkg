#!/usr/bin/env bash
# run-job.sh: one machine of a run ($JOB, from plan.mjs): starts its network, runs the script, and leaves the result in
# $NETWORK_OUT/result and the masked logs in $NETWORK_OUT/logs. Raw output stays in $NETWORK_WORK, which is never uploaded.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); LIVE=$ROOT/devnet/network-times; cd "$ROOT" || exit 2
: "${JOB:?}" "${NETWORK_WORK:?}" "${NETWORK_OUT:?}"; mkdir -p "$NETWORK_WORK" "$NETWORK_OUT/result" "$NETWORK_OUT/logs"
job() { node -p "const v = JSON.parse(process.env.JOB)$1; v === undefined ? '' : v"; }
NAME=$(job .name) WHAT=$(job .what) DEVNET_VERSION_LAYOUT=$(job .layout) BAD=
[ -n "$DEVNET_VERSION_LAYOUT" ] && export DEVNET_VERSION_LAYOUT || unset DEVNET_VERSION_LAYOUT
masked() { node scripts/devnet-network-job.mjs mask; }
note() { echo "$(date -u +%H:%M:%SZ) $*"; }

save() {
  trap - TERM INT
  node "$LIVE/save-job.mjs" || echo "::warning::the logs could not be saved"
  if [ -f .devnet/config.json ] || [ -d .devnet/node1 ]; then timeout 300 ./scripts/devnet.sh stop > "$NETWORK_WORK/devnet-stop.log" 2>&1; fi
}
trap 'BAD="$BAD stopped"; save; exit 143' TERM INT

run() { # NAME SECONDS COMMAND…: its output goes to a log, and the last lines of it to the job's page
  local name=$1 seconds=$2 began=$SECONDS rc; shift 2; echo "::group::$name"
  timeout --kill-after=120 "$seconds" "$@" > "$NETWORK_WORK/$name.log" 2>&1; rc=$?
  tail -40 "$NETWORK_WORK/$name.log" | cut -c1-600 | masked; echo "::endgroup::"
  [ "$rc" = 0 ] || BAD="$BAD $name"; note "$name: exit $rc after $((SECONDS - began)) s"; return "$rc"
}

note "$NAME on $(nproc) processors, layout: ${DEVNET_VERSION_LAYOUT:-this build on every node}"
MACHINE=$(node "$LIVE/speed.mjs") || MACHINE=; export MACHINE; note "machine: ${MACHINE:-not measured}"
if ! ./scripts/devnet-network-job.sh start; then BAD="$BAD start"; save; exit 1; fi

case $WHAT in
  kpis|updates)
    K=$LIVE/edge-kpis.mjs R=$NETWORK_WORK/kpi; N=(--a 9205,.devnet/node5 --b 9206,.devnet/node6 --c 9203,.devnet/node3 --label run --out "$R")
    if run kpi-setup 900 node "$K" "${N[@]}" --parts setup && [ "$WHAT" = updates ]; then
      for i in 1 2 3 4; do run "kpi-main-$i" 1500 node "$K" "${N[@]}" --parts publish,read; done
    elif [ -z "$BAD" ]; then
      run kpi-main 2700 node "$K" "${N[@]}" --parts publish,read,share,queries
      # A third Edge with an empty store joins the public graph.
      if DEVNET_ADDNODE_CONFIG_OVERRIDES='{"store":{"backend":"oxigraph-server","options":{"port":7907}}}' run addnode 900 ./scripts/devnet.sh addnode 7 edge; then
        run kpi-join 2100 node "$K" --a 9205,.devnet/node5 --b 9207,.devnet/node7 --label run --out "$R" --parts join
      fi
      run kpi-cost 300 node "$K" "${N[@]}" --parts cost
    fi
    node "$K" numbers run --out "$R" > "$NETWORK_WORK/numbers.json" && node -e '
      const { readFileSync, writeFileSync } = require("node:fs"), [file, out, name, bad] = process.argv.slice(1);
      writeFileSync(out, JSON.stringify({ name, machine: JSON.parse(process.env.MACHINE || "null"), failed: bad.trim().split(/\s+/).filter(Boolean), ...JSON.parse(readFileSync(file, "utf8")) }));
    ' "$NETWORK_WORK/numbers.json" "$NETWORK_OUT/result/$NAME.json" "$NAME" "$BAD" || BAD="$BAD numbers" ;;
  private)
    bash "$LIVE/delay.sh" on "${DELAY_NODES:-60}" "${DELAY_CHAIN:-30}" > "$NETWORK_WORK/delay.log" 2>&1; note "$(tail -1 "$NETWORK_WORK/delay.log")"
    run private-burst 5400 node "$LIVE/private-burst.mjs" --a 9205,.devnet/node5 --b 9206,.devnet/node6 --out "$NETWORK_WORK/bursts.jsonl"
    bash "$LIVE/delay.sh" off
    node "$LIVE/private-burst.mjs" result "$NETWORK_WORK/bursts.jsonl" > "$NETWORK_WORK/bursts.json" && node -e '
      const { readFileSync, writeFileSync } = require("node:fs"), [file, delay, out, name, bad] = process.argv.slice(1);
      writeFileSync(out, JSON.stringify({ name, machine: JSON.parse(process.env.MACHINE || "null"), failed: bad.trim().split(/\s+/).filter(Boolean), delay: readFileSync(delay, "utf8").trim().split("\n").at(-1), ...JSON.parse(readFileSync(file, "utf8")) }));
    ' "$NETWORK_WORK/bursts.json" "$NETWORK_WORK/delay.log" "$NETWORK_OUT/result/$NAME.json" "$NAME" "$BAD" || BAD="$BAD numbers" ;;
  moved)
    bash "$LIVE/delay.sh" on "${DELAY_NODES:-20}" "${DELAY_CHAIN:-10}" > "$NETWORK_WORK/delay.log" 2>&1; note "$(tail -1 "$NETWORK_WORK/delay.log")"
    run moved-peer 2100 node "$LIVE/moved-peer-live.mjs" --tree "$ROOT" --out "$NETWORK_WORK/moved.jsonl"
    bash "$LIVE/delay.sh" off
    node "$LIVE/moved-peer-live.mjs" result "$NETWORK_WORK/moved.jsonl" > "$NETWORK_WORK/moved.json" && node -e '
      const { readFileSync, writeFileSync } = require("node:fs"), [file, delay, out, name, bad] = process.argv.slice(1);
      writeFileSync(out, JSON.stringify({ name, machine: JSON.parse(process.env.MACHINE || "null"), failed: bad.trim().split(/\s+/).filter(Boolean), delay: readFileSync(delay, "utf8").trim().split("\n").at(-1), ...JSON.parse(readFileSync(file, "utf8")) }));
    ' "$NETWORK_WORK/moved.json" "$NETWORK_WORK/delay.log" "$NETWORK_OUT/result/$NAME.json" "$NAME" "$BAD" || BAD="$BAD numbers" ;;
  timeout)
    # The second member: an Edge with a managed store, whose store can be asked directly.
    DEVNET_ADDNODE_CONFIG_OVERRIDES='{"store":{"backend":"oxigraph-server","options":{"port":7907}}}' run addnode 900 ./scripts/devnet.sh addnode 7 edge
    bash "$LIVE/delay.sh" on "${DELAY_NODES:-20}" "${DELAY_CHAIN:-30}" > "$NETWORK_WORK/delay.log" 2>&1; note "$(tail -1 "$NETWORK_WORK/delay.log")"
    run after-a-timeout 1800 node "$LIVE/after-a-timeout-live.mjs" --tree "$ROOT" --out "$NETWORK_WORK/timeout.jsonl"
    bash "$LIVE/delay.sh" off
    node "$LIVE/after-a-timeout-live.mjs" result "$NETWORK_WORK/timeout.jsonl" > "$NETWORK_WORK/timeout.json" && node -e '
      const { readFileSync, writeFileSync } = require("node:fs"), [file, delay, out, name, bad] = process.argv.slice(1);
      writeFileSync(out, JSON.stringify({ name, machine: JSON.parse(process.env.MACHINE || "null"), failed: bad.trim().split(/\s+/).filter(Boolean), delay: readFileSync(delay, "utf8").trim().split("\n").at(-1), ...JSON.parse(readFileSync(file, "utf8")) }));
    ' "$NETWORK_WORK/timeout.json" "$NETWORK_WORK/delay.log" "$NETWORK_OUT/result/$NAME.json" "$NAME" "$BAD" || BAD="$BAD numbers" ;;
  *) echo "unknown: $WHAT" >&2; BAD=" unknown" ;;
esac
save
note "DONE $NAME, failed:${BAD:- nothing}"
[ -z "$BAD" ]
