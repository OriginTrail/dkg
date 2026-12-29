#!/bin/bash
# cold.sh PART: starts a fresh Blazegraph again and again and runs the first test of the publisher's live suite against it, once each.
part=$1; wait=0; [ $((part % 2)) = 1 ] && wait=20   # In CI the store had been up for about half a minute.
IMG=lyrasis/blazegraph:2.1.5@sha256:56be5edb612e981607edcd4fe1e6d4e66ba3303efc4bb3a7c5c8e6662e598125
docker pull -q "$IMG"
export BLAZEGRAPH_TEST_URL=http://127.0.0.1:9999/bigdata/namespace/kb/sparql DKG_REQUIRE_BLAZEGRAPH=1
config=$PWD/.github/cold/src.config.mjs; end=$((SECONDS + 2400)); n=0; bad=0; odd=0
cd packages/publisher || exit 1
while [ $SECONDS -lt $end ]; do
  n=$((n + 1))
  docker run -d --rm --name store -p 9999:8080 "$IMG" > /dev/null
  until curl -sf -o /dev/null http://127.0.0.1:9999/bigdata/status; do sleep 0.3; done
  sleep "$wait"
  npx --no-install vitest run --config "$config" test/assertion-pull-from.test.ts -t 'checks the exact source pin' > out.txt 2>&1 < /dev/null
  line=$(sed 's/\x1b\[[0-9;]*m//g' out.txt | grep -a 'Tests  ' | tr -s ' ')
  grep -aq 'MISSING-VALUE ' out.txt && odd=$((odd + 1))
  if ! echo "$line" | grep -q '1 passed' || echo "$line" | grep -q failed; then
    bad=$((bad + 1)); echo "cycle $n FAILED: $line"
  fi
  if grep -aq 'MISSING-VALUE' out.txt || ! echo "$line" | grep -q '1 passed'; then
    grep -a 'MISSING-VALUE\|Error:' out.txt | cut -c1-2500 | head -40
    docker logs store 2>&1 | grep -av '^\s*$' | tail -25 | cut -c1-300 | sed 's/^/store log: /'
  fi
  docker kill store > /dev/null; until ! docker inspect store > /dev/null 2>&1; do sleep 0.2; done
done
echo "RESULT part $part wait $wait: $n fresh stores, $odd with a missing value, $bad failed tests"
