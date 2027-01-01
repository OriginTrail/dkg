#!/usr/bin/env bash
#
# Probe: a contract gets a new address in the Hub, and back.
#
#   1. KnowledgeAssetsLifecycle, the contract every publish is sent to and every
#      storage ACK is signed for, gets a second copy at a new address, as a
#      redeploy does (scripts/lib/qa/hub-rotation-contract.mjs).
#   2. Without a restart, a node publishes through the new address. That takes
#      the publisher and a quorum of Cores that have noticed the change.
#      Leave one additional share unpublished across the restore.
#   3. The Hub gets the original address back, and lists every contract as it
#      did before.
#   4. The registered graphs the nodes could read before the first change stay
#      readable for 180 s after the second (hub-rotation-authority.mjs).
#   5. A node publishes through the original address again.
#   6. What those nodes share now still reaches the others. The chain refused
#      every publish that went to an address the Hub had just given up, and an
#      asset whose publish was refused must not hold up its author's list.
#
# Whatever happens in between, the original address is put back at the end.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
export HARDHAT_PORT="${HARDHAT_PORT:-8545}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
AUTHORITY_PROBE="$REPO_ROOT/scripts/lib/qa/hub-rotation-authority.mjs"
CONTRACT_PROBE="$REPO_ROOT/scripts/lib/qa/hub-rotation-contract.mjs"
# A node asks the Hub every 30 s and confirms a change with a second read 31 s
# later. Three times that covers a publish that began in between.
NOTICE_SEC=180
STATE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dkg-hub-rotation.XXXXXX") || exit 1
ROTATION_STATE="$STATE_DIR/contracts.json"
AUTHORITY_STATE="$STATE_DIR/authority.json"

PASS=0
FAIL=0
FAILURES=()

ok()   { PASS=$((PASS+1)); echo "  PASS: $*"; }
fail() { FAIL=$((FAIL+1)); FAILURES+=("$*"); echo "  FAIL: $*"; }
restore() { node "$CONTRACT_PROBE" restore "$DEVNET_DIR" "$ROTATION_STATE"; }
cleanup() {
  local rc=$?
  trap - EXIT
  if [ -f "$ROTATION_STATE" ] && ! restore > /dev/null; then
    echo "  FAIL: the Hub could not be put back as it was"
    rc=1
  fi
  rm -rf "$STATE_DIR"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# publish_to <node> <address>: the node publishes a new asset through that contract, and what it shared for it before.
publish_to() {
  if node "$REPO_ROOT/scripts/lib/devnet-publish-one.mjs" "$1" hub-rotation --within "$NOTICE_SEC" --to "$2" --settle 2>&1 | sed 's/^/  /'; then
    ok "node $1 published through $2"
  else
    fail "node $1 did not publish through $2 within ${NOTICE_SEC}s"
  fi
}

echo "=== Probe: a contract gets a new address in the Hub ==="

if ! node "$AUTHORITY_PROBE" capture "$DEVNET_DIR" "$API_PORT_BASE" "$AUTHORITY_STATE"; then
  fail "could not establish which registered graphs are readable before the rotation"
elif ! COPY=$(node "$CONTRACT_PROBE" rotate "$DEVNET_DIR" "$ROTATION_STATE"); then
  fail "KnowledgeAssetsLifecycle did not get a new address"
else
  ok "KnowledgeAssetsLifecycle has a new address in the Hub: $COPY"
  publish_to 1 "$COPY"
  publish_to 2 "$COPY"
  if EXPECTED_LIFECYCLE="$COPY" node "$REPO_ROOT/scripts/lib/qa/share-arrives.mjs" 1; then
    ok "node 1 left a share sealed for the temporary address unpublished"
  else
    fail "could not establish the unpublished share before restoring the Hub"
  fi
  if ORIGINAL=$(restore); then
    ok "the Hub lists every contract as it did before, KnowledgeAssetsLifecycle at $ORIGINAL"
    if node "$AUTHORITY_PROBE" observe "$DEVNET_DIR" "$API_PORT_BASE" "$AUTHORITY_STATE"; then
      ok "registered graphs stayed readable after the rotation"
    else
      fail "a registered graph was not readable after the rotation"
    fi
    publish_to 1 "$ORIGINAL"
    publish_to 2 "$ORIGINAL"
    if node "$REPO_ROOT/scripts/lib/qa/share-arrives.mjs" 1 2; then
      ok "what nodes 1 and 2 share after the refused publishes reaches the other nodes"
    else
      fail "a share of node 1 or 2 did not reach every other node"
    fi
  else
    fail "the Hub is not as it was before the rotation"
  fi
fi

echo ""
echo "=== Probe summary: PASS=$PASS FAIL=$FAIL ==="
if [ "$FAIL" -gt 0 ]; then
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
