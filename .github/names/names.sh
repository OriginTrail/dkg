#!/bin/bash
# names.sh class|forced|natural|small
J=$RUNNER_TEMP/blazegraph.jar; D=$PWD/.github/names; W=$RUNNER_TEMP/server; mkdir -p "$W"; cd "$W" || exit 1
if [ "$1" = class ]; then
  for how in same unique; do for names in 4 64; do java -cp "$J" "$D/Twice.java" 60 8 $names $how 2>&1 | grep RESULT; done; done
  exit 0
fi
heap=2g; every=0; [ "$1" = forced ] && every=100; [ "$1" = small ] && heap=256m
cat > server.properties <<P
com.bigdata.journal.AbstractJournal.file=$W/store.jnl
com.bigdata.journal.AbstractJournal.bufferMode=DiskRW
com.bigdata.rdf.store.AbstractTripleStore.quads=true
com.bigdata.rdf.store.AbstractTripleStore.statementIdentifiers=false
com.bigdata.rdf.store.AbstractTripleStore.textIndex=false
com.bigdata.rdf.sail.truthMaintenance=false
com.bigdata.rdf.store.AbstractTripleStore.axiomsClass=com.bigdata.rdf.axioms.NoAxioms
P
java -Xmx$heap -Xlog:gc:file="$W/gc.log" -Djetty.host=127.0.0.1 -Dbigdata.propertyFile="$W/server.properties" -jar "$J" > server.log 2>&1 &
pid=$!
for i in $(seq 1 120); do curl -sf -o /dev/null http://127.0.0.1:9999/blazegraph/status && break; sleep 1; done
U=http://127.0.0.1:9999/blazegraph/namespace/kb/sparql
for round in 1 2; do for how in same unique; do node "$D/load.mjs" $U 400 24 $how $pid $every; echo "collections so far: $(grep -c Pause "$W/gc.log")"; done; done
grep -aiE "exception|error" server.log | sort | uniq -c | sort -rn | head -5 | cut -c1-200
kill $pid
