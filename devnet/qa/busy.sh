#!/usr/bin/env bash
# busy.sh: half an hour of publishing, then the suites that were too slow on a network with that history, twice. The nodes' logs stay for the artifact.
set -u
./scripts/devnet-soak-rs.sh 1 1800 > /tmp/soak.log 2>&1; echo "soak: exit $?"; tail -5 /tmp/soak.log | cut -c1-300
for i in 1 2; do
  for suite in "node scripts/devnet-test-subgraphs-and-messages.mjs" "pnpm test:devnet:core-peers-features"; do
    s=$(date +%s); date -u +"%H:%M:%SZ $suite"; $suite > /tmp/busy.log 2>&1; rc=$?
    echo "exit $rc after $(( $(date +%s) - s )) s"; [ "$rc" = 0 ] || grep -nE "FAIL|Error: |not within|×" /tmp/busy.log | cut -c1-600 | head -12
  done
done
