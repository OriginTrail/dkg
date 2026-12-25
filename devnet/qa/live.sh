#!/usr/bin/env bash
# Live test files of the agent package on a stock Blazegraph, as the job "storage Blazegraph integration" runs them.
set -euo pipefail
docker run -d --name qa-blazegraph -p 9999:8080 lyrasis/blazegraph:2.1.5@sha256:56be5edb612e981607edcd4fe1e6d4e66ba3303efc4bb3a7c5c8e6662e598125 > /dev/null
for _ in $(seq 1 60); do curl -sf -o /dev/null http://127.0.0.1:9999/bigdata/status && break; sleep 2; done
export BLAZEGRAPH_TEST_URL=http://127.0.0.1:9999/bigdata/namespace/kb/sparql
pnpm --filter @origintrail-official/dkg-agent exec vitest run --config vitest.blazegraph.config.ts "$@"
