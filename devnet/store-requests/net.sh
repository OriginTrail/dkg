#!/usr/bin/env bash
# net.sh: a six-node network on one machine, nodes 1, 2, 5, 6 with the managed Oxigraph server, 3 and 4 with Blazegraph.
# STORE_CLOSE=1: a new connection for each store request. Results in $OUT.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd); cd "$ROOT" || exit 2
export OUT=${OUT:-/tmp/out} STORE_TIMES=${OUT:-/tmp/out}/times; mkdir -p "$OUT" "$STORE_TIMES"
image=$(node packages/cli/blazegraph-image-metadata.cjs blazegraph-image.json image); docker pull --quiet "$image" || exit 1
export NODE_OPTIONS="--import file://$HERE/record.mjs"
timeout --kill-after=60 1800 ./scripts/devnet.sh start 6 > /tmp/devnet-start.log 2>&1 || { tail -30 /tmp/devnet-start.log | node scripts/devnet-network-job.mjs mask; exit 1; }
echo "::add-mask::$(grep -v '^#' .devnet/node1/auth.token | head -1)"
for i in 1 2 3 4 5 6; do node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).store; console.log(process.argv[2], s?.backend, s?.options?.port ?? s?.options?.url ?? "")' ".devnet/node$i/config.json" "node $i"; done
env -u NODE_OPTIONS node "$HERE/daemon-loop.mjs" 9206 .devnet/node6 | tee "$OUT/daemon-loop-1.txt"
K=(env -u NODE_OPTIONS -u STORE_TIMES node "$HERE/edge-kpis.mjs" --a 9205,.devnet/node5 --b 9206,.devnet/node6 --c 9203,.devnet/node3 --label run --out "$OUT/kpi")
"${K[@]}" --parts setup 2>&1 | tail -5
"${K[@]}" --count 12 --versions 4 --shares 8 --gap 12 --rounds 20 --parts publish,read,share,queries > /tmp/kpi.log 2>&1; echo "measuring: exit $?"; tail -5 /tmp/kpi.log
env -u NODE_OPTIONS node "$HERE/daemon-loop.mjs" 9206 .devnet/node6 | tee "$OUT/daemon-loop-2.txt"
ss -tan | awk 'NR>1{print $1}' | sort | uniq -c
sleep 2; env -u NODE_OPTIONS node "$HERE/edge-kpis.mjs" numbers run --out "$OUT/kpi" > "$OUT/numbers.json"
rm -f "$OUT/kpi/setup.json"; env -u NODE_OPTIONS node "$HERE/sum.mjs" "$OUT" | tee "$OUT/sum.txt"
timeout 300 ./scripts/devnet.sh stop > /dev/null 2>&1; exit 0
