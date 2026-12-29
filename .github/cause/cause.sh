#!/bin/bash
# cause.sh PART: as cold.sh, with a Blazegraph that reports when a name of a query gets a second object, and when a row is kept without a value.
# Even parts: the release jar on this machine. Odd parts: the image of the tests, with the same three classes added.
part=$1; T=$RUNNER_TEMP/cause; mkdir -p "$T/src" "$T/classes" "$T/lib"; here=$PWD/.github/cause
IMG=lyrasis/blazegraph:2.1.5@sha256:56be5edb612e981607edcd4fe1e6d4e66ba3303efc4bb3a7c5c8e6662e598125
raw=https://raw.githubusercontent.com/blazegraph/database
if [ $((part % 2)) = 0 ]; then tag=BLAZEGRAPH_2_1_6_RC; else tag=BLAZEGRAPH_RELEASE_2_1_5; fi
get() { curl --fail --silent --show-error --location --max-time 120 --output "$1" "$2" || exit 1; }
get "$T/src/Var.java" "$raw/$tag/bigdata-core/bigdata/src/java/com/bigdata/bop/Var.java"
get "$T/src/ListBindingSet.java" "$raw/$tag/bigdata-core/bigdata/src/java/com/bigdata/bop/bindingSet/ListBindingSet.java"
get "$T/src/ConcurrentWeakValueCache.java" "$raw/$tag/bigdata-cache/src/main/java/com/bigdata/cache/ConcurrentWeakValueCache.java"
python3 -I "$here/patch.py" "$T/src" || exit 1
if [ $((part % 2)) = 0 ]; then
  J=$T/blazegraph.jar; get "$J" https://github.com/blazegraph/database/releases/download/BLAZEGRAPH_2_1_6_RC/blazegraph.jar
  echo "930c38b5bce7c0ae99701c1f6ef3057c52f3f385d938e1397a3e05561c7df5de  $J" | sha256sum --check --strict || exit 1
  javac -nowarn --release 8 -encoding UTF-8 -cp "$J" -d "$T/classes" "$T"/src/*.java 2>&1 | grep -v "^Note\|^warning" ; [ -f "$T/classes/com/bigdata/bop/Var.class" ] || exit 1
  main=$(unzip -p "$J" META-INF/MANIFEST.MF | tr -d '\r' | sed -n 's/^Main-Class: //p'); echo "starts $main"
  cat > "$T/server.properties" <<P
com.bigdata.journal.AbstractJournal.file=$T/store.jnl
com.bigdata.journal.AbstractJournal.bufferMode=DiskRW
com.bigdata.rdf.store.AbstractTripleStore.quads=true
com.bigdata.rdf.store.AbstractTripleStore.statementIdentifiers=false
com.bigdata.rdf.store.AbstractTripleStore.textIndex=false
com.bigdata.rdf.sail.truthMaintenance=false
com.bigdata.rdf.store.AbstractTripleStore.axiomsClass=com.bigdata.rdf.axioms.NoAxioms
P
  base=http://127.0.0.1:9999/blazegraph
  start() { rm -f "$T/store.jnl"; (cd "$T" && exec java -Xmx2g -Xlog:gc:stdout:uptime -Djetty.host=127.0.0.1 -Dbigdata.propertyFile="$T/server.properties" -cp "$T/classes:$J" "$main") > "$T/server.log" 2>&1 & pid=$!; }
  stop() { kill "$pid"; wait "$pid" 2> /dev/null; }
  log() { cat "$T/server.log"; }
else
  docker pull -q "$IMG"
  war=$(docker run --rm --entrypoint sh "$IMG" -c 'find / -name "*.war" -size +1000k 2> /dev/null | head -1'); echo "war $war"
  docker create --name copy "$IMG" > /dev/null
  if [ -n "$war" ]; then docker cp "copy:$war" "$T/app.war"; (cd "$T/lib" && unzip -q -j ../app.war 'WEB-INF/lib/*.jar')
  else dir=$(docker run --rm --entrypoint sh "$IMG" -c 'find / -type d -name WEB-INF 2> /dev/null | head -1'); echo "folder $dir"; docker cp "copy:$dir/lib/." "$T/lib/"; docker cp "copy:$dir/classes" "$T/old-classes" 2> /dev/null; fi
  docker rm copy > /dev/null
  javac -nowarn --release 8 -encoding UTF-8 -cp "$T/lib/*" -d "$T/classes" "$T"/src/*.java 2>&1 | grep -v "^Note\|^warning"; [ -f "$T/classes/com/bigdata/bop/Var.class" ] || exit 1
  if [ -n "$war" ]; then mkdir -p "$T/w/WEB-INF"; cp -r "$T/classes" "$T/w/WEB-INF/classes"; (cd "$T/w" && zip -q -r ../app.war WEB-INF/classes); chmod 644 "$T/app.war"; mount="$T/app.war:$war"
  else mkdir -p "$T/old-classes"; cp -r "$T/classes/." "$T/old-classes/"; chmod -R a+rX "$T/old-classes"; mount="$T/old-classes:$dir/classes"; fi
  base=http://127.0.0.1:9999/bigdata
  start() { docker run -d --rm --name store -v "$mount" -e JAVA_TOOL_OPTIONS=-verbose:gc -p 9999:8080 "$IMG" > /dev/null; }
  stop() { docker kill store > /dev/null; until ! docker inspect store > /dev/null 2>&1; do sleep 0.2; done; }
  log() { docker logs store 2>&1; }
fi
export BLAZEGRAPH_TEST_URL=$base/namespace/kb/sparql DKG_REQUIRE_BLAZEGRAPH=1
end=$((SECONDS + ${CAUSE_SECONDS:-2100})); n=0; bad=0; odd=0; two=0; other=0; gone=0; shown=0
cd packages/publisher || exit 1
while [ $SECONDS -lt $end ]; do
  n=$((n + 1)); start; tries=0
  until curl -sf -o /dev/null "$base/status"; do sleep 0.3; tries=$((tries + 1)); if [ $tries -gt 200 ]; then echo "does not start"; log | tail -30; exit 1; fi; done
  npx --no-install vitest run --config "$here/src.config.mjs" test/assertion-pull-from.test.ts -t 'checks the exact source pin' > out.txt 2>&1 < /dev/null
  line=$(sed 's/\x1b\[[0-9;]*m//g' out.txt | grep -a 'Tests  ' | tr -s ' ')
  log > log.txt; if [ $n = 1 ]; then echo "first: $line, $(grep -c 'TRACE new' log.txt) new names seen, $(grep -ciE 'gc|pause' log.txt) collections"; grep -a "TRACE new i" log.txt | head -4; fi
  grep -aq 'TRACE two-objects' log.txt && two=$((two + 1)); grep -aq 'TRACE other-object' log.txt && other=$((other + 1)); grep -aq 'TRACE removed-renewed' log.txt && gone=$((gone + 1))
  hit=0; if grep -aq 'MISSING-VALUE' out.txt; then odd=$((odd + 1)); hit=1; fi
  if ! echo "$line" | grep -q '1 passed' || echo "$line" | grep -q failed; then bad=$((bad + 1)); fi
  if [ $hit = 1 ] || { grep -aqE 'TRACE (two-objects|other-object|removed-renewed)' log.txt && [ $shown -lt 3 ]; }; then
    shown=$((shown + 1)); echo "=== cycle $n missing=$hit: $line"; grep -a 'MISSING-VALUE raw' out.txt | cut -c1-200
    grep -anE 'TRACE|GC|Pause|^\s+at com.bigdata' log.txt | grep -aE -A14 'TRACE (two|other|not|removed)|TRACE new i|GC|Pause' | cut -c1-220 | tail -90
  fi
  stop
done
echo "RESULT part $part ($tag): $n fresh stores, $odd with a missing value, $two with two objects for a name, $other with a value under the other object, $gone with a renewed entry removed, $bad failed tests"
