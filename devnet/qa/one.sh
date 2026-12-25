#!/usr/bin/env bash
# one.sh SUITE...: runs suites of the list one after the other as the release run does, each followed by a measurement of how long shares take.
set -u; bad=0; export RESULTS="${RESULTS:-/tmp/one-results}"; mkdir -p "$RESULTS"
for suite in "$@"; do
  s=$(date +%s); date -u +"%H:%M:%SZ RUN $suite"
  if [ "$suite" != start ]; then ONLY_SUITES="$suite" SOAK_RS_SECONDS="${SOAK_RS_SECONDS:-1800}" ./scripts/devnet-comprehensive.sh > "/tmp/one-$suite.log" 2>&1; echo "$suite: exit $? after $(( $(date +%s) - s )) s"; fi
  node devnet/qa/lane.mjs 150 || bad=$((bad+1))
done
echo "RESULT $bad measurements with something missing"; [ "$bad" = 0 ]
