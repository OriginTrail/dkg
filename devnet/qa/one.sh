#!/usr/bin/env bash
# one.sh SUITE...: runs suites of the list one after the other as the release run does, each followed by a measurement of how long shares take.
set -u; bad=0; ONE_RESULTS="${ONE_RESULTS:-$PWD/.devnet/one-results}"; mkdir -p "$ONE_RESULTS"
for suite in "$@"; do
  s=$(date +%s); date -u +"%H:%M:%SZ RUN $suite"
  if [ "$suite" != start ]; then ONLY_SUITES="$suite" SOAK_RS_SECONDS="${SOAK_RS_SECONDS:-1800}" RESULTS_DIR="$ONE_RESULTS/$suite" ./scripts/devnet-comprehensive.sh > "/tmp/one-$suite.log" 2>&1; code=$?; echo "$suite: exit $code after $(( $(date +%s) - s )) s"
    if [ "$code" != 0 ]; then bad=$((bad+1)); find "$ONE_RESULTS/$suite" -name "$suite.log" -exec tail -60 {} \; | cut -c1-400
      find "$ONE_RESULTS/$suite" -name '*.log' -exec grep -lE '^ *\[?(FAIL|FAILED)|✗|FAIL=[1-9]' {} \; | while read -r f; do echo "--- $f"; grep -nE '^ *\[?(FAIL|FAILED)|✗|FAIL=[1-9]' "$f" | head -20 | cut -c1-500; done; fi; fi
  node devnet/qa/lane.mjs 150 || bad=$((bad+1))
done
echo "RESULT $bad red suites and measurements with something missing"; [ "$bad" = 0 ]
