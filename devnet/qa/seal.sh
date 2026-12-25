#!/usr/bin/env bash
# seal.sh TIMES: the seal suite again and again beside a soak, with every answer about shared memory kept. After a failed round it shows
# those answers and what node 1 wrote about the round's graph.
set -u
times=$1; bad=0
sed -i 's#^  \[ "$(code_of "$R")" = "200" \] || return 0$#  printf "%s %s %s\\n" "$(date -u +%H:%M:%S.%3N)" "$(code_of "$R")" "$(body_of "$R" | head -c 600)" >> /tmp/swm-has.log\n&#' scripts/devnet-test-seal-decouple.sh
grep -c "swm-has.log" scripts/devnet-test-seal-decouple.sh
./scripts/devnet-soak-rs.sh 1 2400 > /tmp/soak.log 2>&1 & soak=$!
sleep 240
for i in $(seq 1 "$times"); do
  : > /tmp/swm-has.log; s=$(date +%s)
  ./scripts/devnet-test-issue-1585-named-ka-swm.sh > /tmp/round.log 2>&1; rc=$?
  echo "round $i: exit $rc after $(( $(date +%s) - s )) s"
  if [ "$rc" != 0 ]; then
    bad=$((bad+1)); grep -n "FAIL" /tmp/round.log | cut -c1-300; cat /tmp/swm-has.log
    cg=$(grep -o "cgfree-[0-9]*" /tmp/round.log | head -1)
    [ -n "$cg" ] && grep -a "$cg" .devnet/node1/daemon.log | grep -viE "token|bearer" | tail -60 | cut -c1-330
  fi
done
kill "$soak" 2>/dev/null
echo "RESULT $((times-bad)) of $times rounds passed"; [ "$bad" = 0 ]
