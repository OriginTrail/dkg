#!/usr/bin/env bash
# record.sh: from the root of a built checkout, runs the test lanes of one machine ($JOB, from plan.mjs) with the recorder and leaves its notes in $OUT.
# Failed tests are listed and don't stop anything. The exit code is 1 only when nothing was noted.
set -uo pipefail
TOOLS=$(cd "$(dirname "$0")" && pwd) ROOT=$PWD; : "${JOB:?}" "${WORK:?}" "${OUT:?}"; mkdir -p "$WORK/raw" "$OUT"
while IFS=$'\t' read -r lane job row; do
  raw=$WORK/raw/$lane; mkdir -p "$raw"; began=$SECONDS; echo "::group::$lane"
  if [ -n "$job" ]; then run=(scripts/ci/run-vitest-lanes.mjs --job "$job" --row "$row"); else run=(scripts/ci/run-vitest-junit.mjs --lane "$lane"); fi
  NODE_OPTIONS="--require $TOOLS/record.cjs" RECORD_QUERIES_FROM=$ROOT RECORD_QUERIES_OUT=$raw \
    timeout --kill-after=60 "${LANE_SECONDS:-1800}" node "${run[@]}" > "$WORK/$lane.log" 2>&1 < /dev/null; rc=$?
  echo "$rc" > "$raw/exit.txt"; tail -30 "$WORK/$lane.log" | cut -c1-300; echo "::endgroup::"; echo "$lane: exit $rc after $((SECONDS - began)) s"
done < <(node -e 'for (const l of JSON.parse(process.env.JOB).lanes) console.log([l.lane, l.job ?? "", l.row ?? ""].join("\t"))')
node "$TOOLS/merge.mjs" "$WORK/raw" "$OUT" "$ROOT" "$(node -p 'JSON.parse(process.env.JOB).name')"
