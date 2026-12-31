#!/usr/bin/env bash
# Shared by CI and the manual integration rehearsal. Run from a clean checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
shard="${1:-}"
[[ "$shard" =~ ^[1-4]$ ]] || { echo 'Expected a Hardhat shard from 1 to 4' >&2; exit 1; }

npx hardhat compile --config hardhat.node.config.ts

# CI can restore compiled artifacts, but TypeChain must always be fresh. The
# default config loads @typechain/hardhat and the faster node config does not.
rm -rf typechain
npx hardhat typechain --show-stack-traces
if ! grep -q 'createContextGraph: TypedContractMethod' typechain/contracts/ContextGraphs.ts; then
  echo '::error::typechain ContextGraphs bindings missing createContextGraph method'
  exit 1
fi

# Sort before assigning files round-robin. Keep discovery in the foreground
# so a failing find or sort cannot silently drop part of the suite.
files=$(find test -type f -name '*.test.ts' | sort)
selected=()
index=0
while IFS= read -r file; do
  if [[ -n "$file" ]] && (( index % 4 + 1 == shard )); then
    selected+=("$file")
  fi
  index=$((index + 1))
done <<< "$files"
test "${#selected[@]}" -gt 0
echo "::group::Shard ${shard}/4 — ${#selected[@]} files"
printf '  %s\n' "${selected[@]}"
echo "::endgroup::"

export DKG_MOCHA_REPORT="test-results/solidity-${shard}.json"
rm -f "$DKG_MOCHA_REPORT"
NODE_OPTIONS=--max-old-space-size=8192 pnpm exec hardhat test --network hardhat --config hardhat.node.config.ts "${selected[@]}"
node ../../scripts/ci/check-mocha-report.mjs "$DKG_MOCHA_REPORT"
