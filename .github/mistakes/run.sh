#!/bin/bash
# The check over all devnet suites and their type check, and once with a connection that remembers its answers.
set -u
echo "== check"; pnpm -s test:devnet:manifest > check.log 2>&1; echo "RESULT check $?"; grep -aE "Tests |×|✗|FAIL" check.log | head -20
echo "== types"; pnpm -s typecheck:devnet:suites > types.log 2>&1; echo "RESULT types $?"; head -20 types.log
F=devnet/rich-scenario/automated.test.ts
cp "$F" keep.ts
python3 - "$F" <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf8').read()
assert s.count('devnetProvider(RPC)')==1
open(p,'w',encoding='utf8').write(s.replace('devnetProvider(RPC)','new ethers.JsonRpcProvider(RPC)'))
PY
echo "== with a mistake"; pnpm -s test:devnet:manifest > mistake.log 2>&1; echo "RESULT mistake $?"; grep -aE "×|remembers|rich-scenario" mistake.log | head -8
mv keep.ts "$F"
