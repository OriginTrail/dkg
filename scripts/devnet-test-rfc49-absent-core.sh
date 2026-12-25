#!/usr/bin/env bash
#
# A Core that was off while the first asset of a private graph was published has
# to answer a proof about that asset once it is back.
#
# Cores hold no private data. For a private graph they hold and prove its public
# catalog (OT-RFC-49), which reaches a Core with the request to confirm the
# publish. The Core that is off gets no such request, so it needs the catalog
# from somewhere else after its start.
#
#   1. Node 5 creates and registers a private graph. Core 3 stops.
#   2. Node 5 publishes the graph's first asset; the other three Cores confirm.
#   3. Control: one of them proves this asset on chain.
#   4. Core 3 starts, and has to prove this asset on chain as well, in a proof
#      period that began after it was back in the network.
#
# How Core 3 comes to be asked about this asset: the contract draws a graph by
# its value and then an asset of that graph. On a network of its own nothing else
# has been published, so every draw is this asset. On a used network others
# are drawn too, and 12 periods may not be enough.
#
# The public case is in devnet/core-peers-features.
#
# Run:  ./scripts/devnet.sh start 6 && ./scripts/devnet-test-rfc49-absent-core.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
HARDHAT_PORT="${HARDHAT_PORT:-8545}"
CONTRACTS_JSON="$REPO_ROOT/packages/evm-module/deployments/localhost_contracts.json"
PUBLISHER=5
ABSENT=3
ROUNDS=12
STAMP="$(date +%s)"

say()  { echo "[absent-core] $*"; }
fail() { echo "[absent-core] FAIL: $*" >&2; exit 1; }
# shellcheck source=devnet-lib.sh
. "$SCRIPT_DIR/devnet-lib.sh"
# shellcheck source=devnet-publish-helpers.sh
. "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-proof-helpers.sh
. "$SCRIPT_DIR/devnet-proof-helpers.sh"
# shellcheck source=devnet-upgrade-helpers.sh
. "$SCRIPT_DIR/devnet-upgrade-helpers.sh"

STOPPED=0
bring_back() {
  [ "$STOPPED" = 1 ] || return 0
  "$SCRIPT_DIR/devnet.sh" restart-node "$ABSENT" >/dev/null 2>&1
  rejoin_node "$ABSENT" && STOPPED=0
}
trap 'result=$?; bring_back || result=1; exit $result' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# prove <what it shows> <core>...: one of these Cores proves the asset in a period that begins from now on.
prove() {
  local label="$1" baseline seen rc=0; shift
  baseline="$(devnet_proof_baseline "$@")" || fail "could not take the proof baseline ($label)"
  seen="$(devnet_wait_for_proofs "$baseline" "$KA_ID" any-core "$ROUNDS")" || rc=$?
  [ "$rc" -ne 2 ] || fail "the proof journals could not be checked ($label)"
  [ "$rc" -eq 0 ] || fail "$label: no proof of asset $KA_ID by Core $* within $ROUNDS proof periods. Seen last: $seen"
  say "ok: $label: Core $(field "$seen" asset.core), period $(field "$seen" asset.periodStartBlock), transaction $(field "$seen" asset.txHash)"
}

for n in 1 2 3 4 5; do node_up "$n" || fail "node $n does not answer; start a six-node devnet first"; done
# The quorum of three needs every Core that stays; an earlier suite may have restarted one.
for n in 1 2 4; do rejoin_node "$n" || fail "node $n is not connected to every node"; done

AGENT="$(field "$(body_of "$(api "$PUBLISHER" GET /api/agent/identity)")" agentAddress)"
[ -n "$AGENT" ] || fail "node $PUBLISHER did not report its agent address"
GRAPH="$AGENT/absent-core-$STAMP"
create_graph "$PUBLISHER" "$GRAPH" "absent Core $STAMP" 1 0 "[\"$AGENT\"]" || fail "the private graph was not registered: $LAST_ERROR"

STOPPED=1
"$SCRIPT_DIR/devnet.sh" stop-node "$ABSENT" >/dev/null || fail "Core $ABSENT could not be stopped"
node_up "$ABSENT" && fail "Core $ABSENT still answers after its stop"
NAME="absent-core-$STAMP"
share_statement "$PUBLISHER" "$GRAPH" "$NAME" "urn:absent-core:$STAMP" "published while Core $ABSENT was off" \
  || fail "the asset was not shared, so there is nothing to publish"
KA_ID="$(publish_asset "$PUBLISHER" "$GRAPH" "$NAME")" || fail "the publish was not confirmed"
node_up "$ABSENT" && fail "Core $ABSENT is running again, so it was not off during the publish"
say "asset $KA_ID is published while Core $ABSENT is off"

prove "a Core that confirmed the publish proves the asset" 1 2 4

bring_back || fail "Core $ABSENT is not back in the network"
prove "the Core that was off proves the asset" "$ABSENT"
say "PASS"
