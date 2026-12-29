#!/bin/bash
# image.sh TOOLS VERSION OUT: from the root of a built checkout, runs the trial-*.test.ts of TOOLS as tests of the agent package with Blazegraph as the store. The lines with LOOK are the results.
set -u; T=$1; V=$2; O=$3; R=$PWD; mkdir -p "$O" /tmp/lane-work; cd packages/agent || exit 1
cp "$T"/trial-*.test.ts test/; [ -f test/_helpers/catch-up-lanes.ts ] || cp "$T/catch-up-lanes.ts" test/_helpers/
export LANE_CHECKOUT=$R LANE_OUT=/tmp/lane-work LANE_WORKERS=1
C=$(docker ps -q --filter "ancestor=lyrasis/blazegraph:2.1.5@sha256:56be5edb612e981607edcd4fe1e6d4e66ba3303efc4bb3a7c5c8e6662e598125" | head -1); [ -n "$C" ] || C=$(docker ps -q | head -1)
{ docker exec "$C" sh -c 'java -version 2>&1; java -XshowSettings:properties -version 2>&1 | grep -i "encoding\|charset\|user.language"; env | grep -i "^LANG\|^LC_\|JAVA"' ; } > "$O/image.txt" 2>&1; cat "$O/image.txt"
run() { # NAME CONFIG STORE ONE_DELETE FILES…
  local n=$1 c=$2 s=$3 d=$4; shift 4; echo "== $n"
  LANE_CONFIG=$c LANE_STORE=$s LANE_ONE_DELETE=$d timeout 1500 npx --no-install vitest run "$@" --config "$T/lane.config.mjs" --reporter=default --reporter=json --outputFile.json="$O/$n.json" > "$O/$n.log" 2>&1; echo "$n: exit $?"
  grep -a "^LOOK\|^ *Tests \|^ *Test Files " "$O/$n.log" | cut -c1-900
}
U=vitest.unit.config.ts; I=vitest.config.ts; [ -f $U ] || U=$I
for f in half held gap; do run $f $I blazegraph 0 test/trial-$f.test.ts; run $f-embedded $I oxigraph 0 test/trial-$f.test.ts; done
run publish $I blazegraph 0 test/trial-half-publish.test.ts; run publish-embedded $I oxigraph 0 test/trial-half-publish.test.ts
run again $I blazegraph 0 test/trial-again.test.ts
if [ "$V" = new ]; then
  L=(test/unconfirmed-publish-records.test.ts test/late-publish-by-another-node.test.ts test/private-swm-recovery-asset-lock.test.ts)
  run delete-with-count $I blazegraph 1 "${L[@]}"
fi
grep -ah "^LOOK" "$O"/*.log > "$O/look.txt"; { echo '```'; for f in "$O"/*.log; do echo "== $(basename "$f")"; grep -a "^LOOK\|^ *Tests " "$f" | cut -c1-900; done; echo '```'; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
[ -s "$O/look.txt" ]
