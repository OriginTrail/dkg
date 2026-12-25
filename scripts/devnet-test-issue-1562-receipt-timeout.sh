#!/usr/bin/env bash
# Live-devnet config/deadline regression for #1562. A temporary node uses a 3s
# receipt deadline; Hardhat automine is paused and the publish must return the
# configured RPC_TIMEOUT on that deadline (not after the transport's 5s attempt
# plus poll sleep, and not the old hard-coded timeout).
#
# A transaction that is still unmined at the deadline is sent again with a higher
# fee and waited for again, at most twice (stuck-transaction-recovery.ts), so the
# whole wait is three deadlines: 9s here, plus what the publish does before it
# sends.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
NODE="${RECEIPT_TIMEOUT_TEST_NODE:-7}"
NODE_DIR="$DEVNET_DIR/node$NODE"
CG="${DEVNET_CONTEXT_GRAPH:-devnet-test}"
RESTORE_INTERVAL_MS="${HARDHAT_BLOCK_INTERVAL_MS:-1000}"
mining_paused=0

fail() { echo "[#1562] FAIL: $*" >&2; exit 1; }
rpc() { curl -fsS -H 'Content-Type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$RPC" >/dev/null; }
cleanup() {
  if [[ "$mining_paused" == 1 ]]; then
    rpc evm_setAutomine '[true]' || true
    rpc evm_setIntervalMining "[$RESTORE_INTERVAL_MS]" || true
    rpc evm_mine '[]' || true
  fi
  "$ROOT/scripts/devnet.sh" stop-node "$NODE" >/dev/null 2>&1 || true
  rm -rf "$NODE_DIR"
}
# The clean-up removes node $NODE, so it is set up only once we know that the
# node is not there yet: it is this run's own.
[[ ! -d "$NODE_DIR" ]] || fail "$NODE_DIR already exists"
# Mining is paused on the chain of this network, the one its node 1 was started
# against, and never on whatever else listens on the default port.
network_rpc="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).chain.rpcUrl' \
  "$DEVNET_DIR/node1/config.json" 2>/dev/null)" || network_rpc=""
[[ "$network_rpc" =~ ^http://127\.0\.0\.1:([0-9]+)$ ]] \
  || fail "no local chain address in $DEVNET_DIR/node1/config.json; start the network first"
export HARDHAT_PORT="${BASH_REMATCH[1]}" # devnet.sh configures the new node with it
RPC="${DEVNET_RPC:-$network_rpc}"
trap cleanup EXIT INT TERM
"$ROOT/scripts/devnet.sh" addnode "$NODE" edge >/dev/null
"$ROOT/scripts/devnet.sh" stop-node "$NODE" >/dev/null
NODE_DIR="$NODE_DIR" node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const path = join(process.env.NODE_DIR, 'config.json');
const config = JSON.parse(readFileSync(path, 'utf8'));
config.chain = { ...config.chain, receiptTimeoutMs: 3000 };
writeFileSync(path, JSON.stringify(config, null, 2));
NODE
"$ROOT/scripts/devnet.sh" restart-node "$NODE" >/dev/null

. "$ROOT/scripts/devnet-lib.sh"
for _ in $(seq 1 90); do
  [[ "$(code_of "$(api "$NODE" GET /api/status)")" == 200 ]] && break
  sleep 1
done
[[ "$(code_of "$(api "$NODE" GET /api/status)")" == 200 ]] || fail "temporary node not ready"
api "$NODE" POST /api/identity/ensure '{}' >/dev/null || true

name="issue-1562-$(date +%s)-$$"; subject="urn:issue:1562:$name"
api "$NODE" POST /api/knowledge-assets "{\"contextGraphId\":\"$CG\",\"name\":\"$name\"}" >/dev/null
api "$NODE" POST "/api/knowledge-assets/$name/wm/write" \
  "{\"contextGraphId\":\"$CG\",\"quads\":[{\"subject\":\"$subject\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"receipt deadline probe\\\"\",\"graph\":\"\"}]}" >/dev/null
api "$NODE" POST "/api/knowledge-assets/$name/wm/finalize" "{\"contextGraphId\":\"$CG\"}" >/dev/null
api "$NODE" POST "/api/knowledge-assets/$name/swm/share" "{\"contextGraphId\":\"$CG\"}" >/dev/null

# Devnet enables interval mining by default. Disabling automine alone still
# creates a block every second and can confirm the probe transaction, so pause
# both mining modes and restore the configured interval in cleanup.
mining_paused=1
rpc evm_setIntervalMining '[0]'
rpc evm_setAutomine '[false]'
started_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
response="$(api "$NODE" POST "/api/knowledge-assets/$name/vm/publish" "{\"contextGraphId\":\"$CG\"}")"
elapsed_ms=$(( $(node -e 'process.stdout.write(String(Date.now()))') - started_ms ))
body="$(body_of "$response")"
[[ "$(code_of "$response")" == 504 ]] || fail "expected 504 RPC timeout, got $(code_of "$response"): $body"
[[ "$body" == *3000ms* ]] || fail "response did not report configured 3000ms deadline: $body"
[[ "$body" == *"deadline renewed 2x"* ]] || fail "response did not report the two further waits: $body"
[[ "$elapsed_ms" -ge 9000 && "$elapsed_ms" -lt 15000 ]] || fail "overall deadline took ${elapsed_ms}ms"
echo "[#1562] PASS: live receipt wait honored the configured deadline, three times over (${elapsed_ms}ms)"
