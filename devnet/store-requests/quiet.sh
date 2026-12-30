#!/usr/bin/env bash
# quiet.sh: a six-node network on one machine; the speed test's queries and spread queries on node 6 while nothing else happens. Results in $OUT.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd); cd "$ROOT" || exit 2
export OUT=${OUT:-/tmp/out}; mkdir -p "$OUT"
image=$(node packages/cli/blazegraph-image-metadata.cjs blazegraph-image.json image); docker pull --quiet "$image" || exit 1
node -e 'const t=performance.now();let x=0;for(let i=0;i<3e8;i++)x=(x+i*7)%1000003;console.log("speed of this machine:",Math.round(performance.now()-t),"ms",x)' | tee "$OUT/machine.txt"
timeout --kill-after=60 1800 ./scripts/devnet.sh start 6 > /tmp/devnet-start.log 2>&1 || { tail -30 /tmp/devnet-start.log | node scripts/devnet-network-job.mjs mask; exit 1; }
for i in 5 6; do echo "::add-mask::$(grep -v '^#' .devnet/node$i/auth.token | head -1)"; done
K=(node "$HERE/edge-kpis.mjs" --a 9205,.devnet/node5 --b 9206,.devnet/node6 --label run --out "$OUT/kpi")
"${K[@]}" --parts setup 2>&1 | tail -3
"${K[@]}" --count 6 --versions 1 --parts publish,read > /tmp/kpi.log 2>&1; echo "publishing: exit $?"; tail -3 /tmp/kpi.log
sleep 90
for i in 1 2 3; do "${K[@]}" --rounds 20 --parts queries > /tmp/kpi.log 2>&1; echo "queries: exit $?"; sleep 25; done
node "$HERE/quiet.mjs" "$OUT"; echo "quiet: exit $?"
sleep 65
for i in 5 6; do node scripts/devnet-network-job.mjs mask < .devnet/node$i/daemon.log > "$OUT/node$i.log"; done
node "$HERE/edge-kpis.mjs" numbers run --out "$OUT/kpi" > "$OUT/numbers.json"
{ cat "$OUT/machine.txt"; node "$HERE/quiet-sum.mjs" "$OUT"; } | tee "$OUT/sum.txt"
rm -f "$OUT/kpi/setup.json"; timeout 300 ./scripts/devnet.sh stop > /dev/null 2>&1; exit 0
