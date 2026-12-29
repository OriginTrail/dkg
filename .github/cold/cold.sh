#!/bin/bash
# cold.sh PART: starts a fresh Blazegraph of the image that the nodes use again and again and runs the first test of the publisher's live suite against it, once each.
part=$1; wait=0; [ $((part % 2)) = 1 ] && wait=20   # In CI the store had been up for about half a minute.
IMG=$(node -p 'require("./blazegraph-image.json").image'); docker pull -q "$IMG"
# Parts 0 to 3 as on a local network, without options. Parts 4 to 7 as a node starts its own server.
opts=(); [ "$part" -ge 4 ] && opts=(-e "TOMCAT_JAVA_OPTS=-Xmx4096m -XX:+ExitOnOutOfMemoryError")
node packages/cli/blazegraph-image-metadata.cjs --namespace-xml trial > /tmp/trial.xml || exit 1
docker run --rm --entrypoint sh "$IMG" -c "java -version 2>&1 | head -3"
export BLAZEGRAPH_TEST_URL=http://127.0.0.1:9999/bigdata/namespace/trial/sparql DKG_REQUIRE_BLAZEGRAPH=1
config=$PWD/.github/cold/src.config.mjs; end=$((SECONDS + 2400)); n=0; bad=0; odd=0
cd packages/publisher || exit 1
while [ $SECONDS -lt $end ]; do
  n=$((n + 1))
  docker run -d --rm --name store -p 9999:8080 "${opts[@]}" "$IMG" > /dev/null
  until curl -sf -o /dev/null http://127.0.0.1:9999/bigdata/status; do sleep 0.3; done
  code=$(curl -s -o /dev/null -w "%{http_code}" -X POST http://127.0.0.1:9999/bigdata/namespace -H "Content-Type: application/xml" --data-binary @/tmp/trial.xml)
  [ "$code" = 201 ] || echo "cycle $n: namespace $code"
  [ "$n" = 1 ] && docker exec store sh -c "ps ax -o args 2> /dev/null | grep -a java | head -1 | cut -c1-900"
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
