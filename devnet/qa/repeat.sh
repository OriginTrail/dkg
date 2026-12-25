#!/usr/bin/env bash
# repeat.sh TIMES command...: runs the command TIMES times, prints one line per round and the end of its output, a longer one when it failed. Exit 1 when a round failed.
times=$1; shift; bad=0
for i in $(seq 1 "$times"); do
  s=$(date +%s); "$@" > "round-$i.tmp" 2>&1; rc=$?
  echo "round $i: exit $rc after $(( $(date +%s) - s )) s"
  if [ "$rc" = 0 ]; then tail -25 "round-$i.tmp"; else bad=$((bad+1)); tail -45 "round-$i.tmp"; fi
  rm -f "round-$i.tmp"
done
echo "RESULT $((times-bad)) of $times rounds passed"; [ "$bad" = 0 ]
