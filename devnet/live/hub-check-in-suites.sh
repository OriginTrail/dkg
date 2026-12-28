#!/usr/bin/env bash
# Stands in for scripts/devnet-probe-hub-rotation.sh inside the comprehensive run: my own questions first, then the repository's check.
ROOT=$(cd "$(dirname "$0")/.." && pwd); OUT=${OUT:-$ROOT/out}
date -u +"%H:%M:%SZ the check's place in the suites"
timeout 1500 node "$ROOT/devnet/live/hub-live.mjs" --devnet "$ROOT/.devnet" --tree "$ROOT" --graphs 0 --rotations 5 --rounds 24 --minutes 24 2>&1 | tee "$OUT/hub-live-in-suites.log"; a=${PIPESTATUS[0]}
bash "$ROOT/scripts/devnet-probe-hub-rotation.original.sh" 2>&1 | tee "$OUT/probe-in-suites.log"; b=${PIPESTATUS[0]}
echo "hub-live $a, probe $b"; [ "$a" = 0 ] && [ "$b" = 0 ]
