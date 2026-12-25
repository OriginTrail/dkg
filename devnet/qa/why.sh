#!/usr/bin/env bash
# why.sh SUITE...: as one.sh, then every reason a node gave for a list it could not make, with the first and last time.
bash devnet/qa/one.sh "$@"; code=$?
for n in 1 2 3 4 5 6; do
  echo "== node $n"; grep -a "QA-WHY" ".devnet/node$n/daemon.log" 2>/dev/null | sed -E 's/ attempt [0-9]+:/:/; s/system [0-9a-f-]+ //' \
    | awk '{t=$2; k=$0; sub(/^[^ ]+ [^ ]+ /,"",k); if(!(k in f)){f[k]=t; o[++c]=k} l[k]=t; n[k]++} END{for(i=1;i<=c;i++){k=o[i]; print n[k] "x " f[k] " - " l[k] " " k}}' | cut -c1-900 | head -40
done
exit $code
