#!/usr/bin/env bash
# =============================================================================
# rfc27-mainnet-fork-hub.sh — the Hub owner's two transactions, on a LOCAL
# anvil fork of Base or Gnosis mainnet, sent as the impersonated Hub owner:
#   1. step 998's Hub transaction (Hub.setAndReinitializeContracts), as the
#      deploy log printed it;
#   2. the activation at the CURRENT epoch,
#      Hub.forwardCall(QueryInferenceStorage, setActivationEpoch(E)).
# Each is simulated first (cast call) and must not revert. Then its gas is
# estimated and checked against 2^24 and the block gas limit, and it is sent
# with --unlocked, at the estimate plus a quarter and 50,000 (as gasLimitFor in
# scripts/rfc27/tx.ts), capped under 2^24 and at the block gas limit. Nothing
# is signed, and no key is read.
#
# Usage, from packages/evm-module, after the fork deploy:
#   scripts/rfc27-mainnet-fork-hub.sh base_mainnet cache/rfc27-mainnet-fork/base_mainnet-deploy.log
# Environment:
#   ANVIL_PORT (8545). The URL is always http://127.0.0.1:$ANVIL_PORT.
#   FROM: the account to send as. Defaults to Hub.owner(). Any address that
#     Hub.onlyOwnerOrMultiSigOwner admits works, such as an owner a multisig
#     Hub owner reports.
#   ACTIVATION: "current" (default) or a number.
# =============================================================================
set -euo pipefail

NET=${1:?usage: $0 base_mainnet|gnosis_mainnet <deploy log>}
LOG=${2:?usage: $0 base_mainnet|gnosis_mainnet <deploy log>}
R="http://127.0.0.1:${ANVIL_PORT:-8545}"
GAS_CAP=16777216 # 2^24, EIP-7825's per-transaction cap

case "$NET" in
  base_mainnet) WANT_CHAIN=8453 ;;
  gnosis_mainnet) WANT_CHAIN=100 ;;
  *) echo "refusing: $NET is not base_mainnet or gnosis_mainnet" >&2; exit 2 ;;
esac

# --- guard: a local anvil fork of that mainnet, nothing else ----------------
CLIENT=$(cast client -r "$R")
case "$CLIENT" in anvil/*) ;; *) echo "refusing: $R answers as $CLIENT, not anvil" >&2; exit 2 ;; esac
CHAIN=$(cast chain-id -r "$R")
[ "$CHAIN" = "$WANT_CHAIN" ] || { echo "refusing: chain id $CHAIN is not $NET's $WANT_CHAIN" >&2; exit 2; }
FORK_BLOCK=$(cast rpc anvil_nodeInfo -r "$R" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const f=(JSON.parse(s).forkConfig||{}).forkBlockNumber;if(f===undefined||f===null)process.exit(3);console.log(f)})') \
  || { echo "refusing: the anvil on $R is not a fork" >&2; exit 2; }
echo "local anvil fork of $NET (chain $CHAIN) at block $FORK_BLOCK"

HUB=$(node -p "require('./deployments/${NET}_contracts.json').contracts.Hub.evmAddress")
OWNER=$(cast call "$HUB" 'owner()(address)' -r "$R")
FROM=${FROM:-$OWNER}
echo "Hub $HUB, owner $OWNER, sending as $FROM"

impersonate() {
  cast rpc anvil_impersonateAccount "$1" -r "$R" >/dev/null
  cast rpc anvil_setBalance "$1" 0x56BC75E2D63100000 -r "$R" >/dev/null # 100 ETH, for gas
}

# The gas limit sent for an estimate: a quarter and 50,000 more, as gasLimitFor in scripts/rfc27/tx.ts, never at or
# above 2^24 and never above the block gas limit. The caller has checked the estimate against both.
limit_for() { # estimate block-gas-limit
  local limit=$(( $1 + $1 / 4 + 50000 ))
  [ "$limit" -lt "$GAS_CAP" ] || limit=$(( GAS_CAP - 1 ))
  [ "$limit" -le "$2" ] || limit=$2
  echo "$limit"
}

# Simulate, estimate, check the caps, send; prints the gas used.
send_checked() { # label to data
  local label=$1 to=$2 data=$3 est block limit receipt status used
  cast call "$to" --data "$data" --from "$FROM" -r "$R" >/dev/null || { echo "✗ $label: the simulation reverts" >&2; return 1; }
  est=$(cast estimate "$to" "$data" --from "$FROM" -r "$R" 2>&1) || { echo "✗ $label: the gas estimate failed: $est" >&2; return 1; }
  case "$est" in ''|*[!0-9]*) echo "✗ $label: the gas estimate answered '$est'" >&2; return 1 ;; esac
  if [ "$est" -ge "$GAS_CAP" ]; then echo "✗ $label: estimate $est is not under 2^24" >&2; return 1; fi
  # --field, not --json: cast 1.8 wraps a block's JSON in an envelope. BigInt reads the field in decimal or hex.
  block=$(cast block latest --field gasLimit -r "$R" | node -p 'BigInt(require("fs").readFileSync(0, "utf8").trim()).toString()') \
    || { echo "✗ $label: the block gas limit could not be read" >&2; return 1; }
  if [ "$est" -gt "$block" ]; then echo "✗ $label: estimate $est is above the block gas limit $block" >&2; return 1; fi
  limit=$(limit_for "$est" "$block")
  receipt=$(cast send "$to" --data "$data" --from "$FROM" --unlocked --gas-limit "$limit" -r "$R" --json)
  status=$(printf '%s' "$receipt" | node -p 'JSON.parse(require("fs").readFileSync(0)).status')
  used=$(printf '%s' "$receipt" | node -p 'BigInt(JSON.parse(require("fs").readFileSync(0)).gasUsed).toString()')
  if [ "$status" != "0x1" ] && [ "$status" != "1" ]; then echo "✗ $label: status $status" >&2; return 1; fi
  echo "✓ $label: estimate $est, gas used $used, sent with limit $limit"
}

impersonate "$FROM"

# --- before the Hub transaction ---------------------------------------------
PS_OLD=$(cast call "$HUB" 'getContractAddress(string)(address)' ParametersStorage -r "$R")
TREASURY=$(cast call "$PS_OLD" 'protocolTreasury()(address)' -r "$R")
echo "ParametersStorage before: $PS_OLD, protocolTreasury $TREASURY"
[ "$TREASURY" = "0x0000000000000000000000000000000000000000" ] \
  || { echo "✗ protocolTreasury is set: registering PublishingConviction 10.4.0 or later with a treasury needs a decision first" >&2; exit 1; }

# --- 1. step 998's Hub transaction ------------------------------------------
LINE=$(grep -F 'Hub owner transaction (JSON):' "$LOG" | tail -1 || true)
[ -n "$LINE" ] || { echo "✗ $LOG holds no 'Hub owner transaction (JSON)' line: did 998 send it itself, or fail?" >&2; exit 1; }
TO=$(printf '%s' "${LINE#*: }" | node -p 'JSON.parse(require("fs").readFileSync(0)).to')
DATA=$(printf '%s' "${LINE#*: }" | node -p 'JSON.parse(require("fs").readFileSync(0)).data')
[ "$(printf '%s' "$TO" | tr 'A-F' 'a-f')" = "$(printf '%s' "$HUB" | tr 'A-F' 'a-f')" ] || { echo "✗ the printed transaction is to $TO, not the Hub" >&2; exit 1; }
echo "Hub transaction: $(( (${#DATA} - 2) / 2 )) bytes of calldata"
send_checked 'Hub.setAndReinitializeContracts (998)' "$HUB" "$DATA"

# --- 2. the activation at the current epoch ---------------------------------
QIS=$(cast call "$HUB" 'getContractAddress(string)(address)' QueryInferenceStorage -r "$R")
CHRONOS=$(cast call "$HUB" 'getContractAddress(string)(address)' Chronos -r "$R")
E=$(cast call "$CHRONOS" 'getCurrentEpoch()(uint256)' -r "$R" | awk '{print $1}')
case "${ACTIVATION:-current}" in current) A=$E ;; *) A=$ACTIVATION ;; esac
BEFORE=$(cast call "$QIS" 'activationEpoch()(uint40)' -r "$R" | awk '{print $1}')
[ "$BEFORE" = "0" ] || { echo "✗ activationEpoch is already $BEFORE" >&2; exit 1; }
ACT=$(cast calldata 'setActivationEpoch(uint40)' "$A")
FWD=$(cast calldata 'forwardCall(address,bytes)' "$QIS" "$ACT")
send_checked "Hub.forwardCall(QueryInferenceStorage, setActivationEpoch($A)), current epoch $E" "$HUB" "$FWD"
AFTER=$(cast call "$QIS" 'activationEpoch()(uint40)' -r "$R" | awk '{print $1}')
[ "$AFTER" = "$A" ] || { echo "✗ activationEpoch reads $AFTER, not $A" >&2; exit 1; }
echo "✓ activationEpoch $AFTER (current epoch $E)"
