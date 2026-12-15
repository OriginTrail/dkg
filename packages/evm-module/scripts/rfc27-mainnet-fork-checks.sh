#!/usr/bin/env bash
# =============================================================================
# rfc27-mainnet-fork-checks.sh — the reads that decide the mainnet deploy
# rehearsal, on a LOCAL anvil fork of Base or Gnosis mainnet, after the fork
# deploy, step 998's Hub transaction and the activation. It only reads.
#
#   1. ParametersStorage is a new contract and the old one left the Hub. Every
#      one of the old one's 17 values is the same in the new one; only new
#      fields were added.
#   2. The ACK quorum is unchanged: Base 2, Gnosis 3. protocolTreasury is still
#      unset.
#   3. The marketplace settings are in ParametersStorage, with the approved
#      values.
#   4. Every contract that caches ParametersStorage's address was
#      re-initialized onto the new one, ContextGraphs included.
#   5. The views the 10.2.1 node calls answer the same values from their old
#      places: QueryInferenceStorage.batchState(),
#      ServiceSubscriptionsStorage.maxBudgetsPerSubscription(), and
#      ServiceSpendingStorage.effectiveBaseServiceCap().
#   6. The activation epoch is the current epoch, and the pool isn't paused.
#   7. The replaced PublishingConviction, StakingV10 and StakingKPI left the
#      Hub. Versions are printed, and compared where EXPECT_VERSIONS names them.
#
# Usage, from packages/evm-module:
#   scripts/rfc27-mainnet-fork-checks.sh base_mainnet | tee cache/rfc27-mainnet-fork/base_mainnet-checks.txt
# Exits 1 on any failed check.
#
# ADJUST once the contracts branch fixes them (see the block below):
#   - the getter names of the new ParametersStorage fields (PS_*_GETTERS take
#     space-separated candidates; the first that answers is used);
#   - the contracts that cache ParametersStorage (READERS, EXTRA_READERS);
#   - EXPECT_VERSIONS, e.g. "PublishingConviction=10.5.0,ServiceSubscriptions=1.5.0".
# =============================================================================
set -uo pipefail

NET=${1:?usage: $0 base_mainnet|gnosis_mainnet}
R="http://127.0.0.1:${ANVIL_PORT:-8545}"
case "$NET" in
  base_mainnet) WANT_CHAIN=8453; WANT_QUORUM=2 ;;
  gnosis_mainnet) WANT_CHAIN=100; WANT_QUORUM=3 ;;
  *) echo "refusing: $NET is not base_mainnet or gnosis_mainnet" >&2; exit 2 ;;
esac

# ---- ADJUST: the approved values (Brana, 15 Dec) and the getter names -------
WANT_LAMBDA=5000; WANT_ITEMS=256; WANT_GROUPS=32; WANT_BUDGETS=16; WANT_CAP=0; WANT_LEAD=1
LAMBDA_GETTERS=${PS_LAMBDA_GETTERS:-"lambdaBps queryInferenceLambdaBps marketplaceLambdaBps"}
ITEMS_GETTERS=${PS_ITEMS_GETTERS:-"maxItemsPerBatch queryInferenceMaxItemsPerBatch"}
GROUPS_GETTERS=${PS_GROUPS_GETTERS:-"maxGroupsPerBatch queryInferenceMaxGroupsPerBatch"}
BUDGETS_GETTERS=${PS_BUDGETS_GETTERS:-"maxBudgetsPerSubscription"}
CAP_GETTERS=${PS_CAP_GETTERS:-"baseServiceCapPerWindow"}
LEAD_GETTERS=${PS_LEAD_GETTERS:-"subscriptionLeadEpochs maxSubscriptionLeadEpochs subscriptionEpochsAhead"}
# The contracts that cache ParametersStorage's address at initialize() and
# expose it as parametersStorage(), at 10.2.1. ShardingTable and
# ContextGraphWaiverStorage look it up through the Hub on every call instead.
READERS="Ask AskStorage ContextGraphs DKGStakingConvictionNFT KnowledgeAssetsLifecycle Profile PublishingConviction
QueryInferenceSettlement RandomSampling ServiceSubscriptions StakingKPI StakingV10 StakingV10Ledger"
# Readers the contracts branch may add. Each is checked when it exposes parametersStorage(), else warned.
EXTRA_READERS=${EXTRA_READERS:-"ServiceSubscriptionsWallet QueryInferenceStorage ServiceSubscriptionsStorage ServiceSpendingStorage"}
# ParametersStorage 10.0.4's 17 fields, which a new version must carry over unchanged.
LEGACY_UINTS="minimumStake maximumStake stakeWithdrawalDelay nodeAskUpdateDelay operatorFeeUpdateDelay
opWalletsLimitOnProfileCreation shardingTableSizeLimit minimumRequiredSignatures askUpperBoundFactor askLowerBoundFactor
maxOperatorFee v81ReleaseEpoch publishingConvictionEpochs protocolTreasuryFee contextGraphRegistrationDeposit
minPcaCommitmentForCgWaiver"
ZERO=0x0000000000000000000000000000000000000000
# ------------------------------------------------------------------------------

PASS=0; FAIL=0; WARN=0
ok() { echo "✓ $*"; PASS=$((PASS + 1)); }
bad() { echo "✗ $*"; FAIL=$((FAIL + 1)); }
warn() { echo "! $*"; WARN=$((WARN + 1)); }
lc() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
eq() { if [ "$(lc "$2")" = "$(lc "$3")" ]; then ok "$1: $2"; else bad "$1: $2, want $3"; fi; }
u() { cast call "$1" "$2()(uint256)" -r "$R" 2>/dev/null | awk '{print $1}'; } # a uint getter; empty if absent
addr() { cast call "$1" "$2()(address)" -r "$R" 2>/dev/null; }
hubAddr() { cast call "$HUB" 'getContractAddress(string)(address)' "$1" -r "$R" 2>/dev/null; }
tracked() { node -p "require('./deployments/${NET}_contracts.json').contracts['$1'].evmAddress"; }
first_uint() { # addr candidates... -> "getter value" of the first getter that answers
  local a=$1 g v; shift
  for g in "$@"; do v=$(u "$a" "$g"); if [ -n "$v" ]; then echo "$g $v"; return 0; fi; done
  return 1
}
ps_value() { # label want candidates...
  local label=$1 want=$2 r; shift 2
  if r=$(first_uint "$PS" "$@"); then eq "ParametersStorage.${r% *}() — $label" "${r#* }" "$want"
  else bad "$label: ParametersStorage answers none of $*; set its getter name"; fi
}

# ---- guard: a local anvil fork of that mainnet, nothing else ----------------
CLIENT=$(cast client -r "$R") || exit 2
case "$CLIENT" in anvil/*) ;; *) echo "refusing: $R answers as $CLIENT, not anvil" >&2; exit 2 ;; esac
CHAIN=$(cast chain-id -r "$R")
[ "$CHAIN" = "$WANT_CHAIN" ] || { echo "refusing: chain id $CHAIN is not $NET's $WANT_CHAIN" >&2; exit 2; }
cast rpc anvil_nodeInfo -r "$R" | grep -q '"forkBlockNumber"' || { echo "refusing: the anvil on $R is not a fork" >&2; exit 2; }
echo "local anvil fork of $NET (chain $CHAIN), block $(cast block-number -r "$R")"

HUB=$(tracked Hub)
PS=$(hubAddr ParametersStorage)
PS_OLD=$(tracked ParametersStorage)
CHRONOS=$(hubAddr Chronos)
E=$(cast call "$CHRONOS" 'getCurrentEpoch()(uint256)' -r "$R" | awk '{print $1}')
echo "Hub $HUB; ParametersStorage $PS (before the deploy $PS_OLD); current epoch $E"

echo; echo "== 1. ParametersStorage replaced, every old value carried over"
if [ "$(lc "$PS")" != "$(lc "$PS_OLD")" ]; then ok "ParametersStorage is a new contract, version $(cast call "$PS" 'version()(string)' -r "$R" 2>/dev/null)"
else bad "the Hub still names the old ParametersStorage $PS_OLD"; fi
eq "the old ParametersStorage left the Hub's contract set" "$(cast call "$HUB" 'isContract(address)(bool)' "$PS_OLD" -r "$R")" false
for g in $LEGACY_UINTS; do
  old=$(u "$PS_OLD" "$g"); new=$(u "$PS" "$g")
  if [ -z "$new" ]; then bad "$g: the new ParametersStorage has no such getter"
  elif [ "$old" = "$new" ]; then ok "$g: $new, as before"
  else bad "$g: $new, was $old"; fi
done
eq "protocolTreasury, as before" "$(addr "$PS" protocolTreasury)" "$(addr "$PS_OLD" protocolTreasury)"

echo; echo "== 2. ACK quorum and treasury"
eq "minimumRequiredSignatures on $NET" "$(u "$PS" minimumRequiredSignatures)" "$WANT_QUORUM"
eq "protocolTreasury unset" "$(addr "$PS" protocolTreasury)" "$ZERO"

echo; echo "== 3. marketplace settings in ParametersStorage"
ps_value "λ" "$WANT_LAMBDA" $LAMBDA_GETTERS
ps_value "items per batch" "$WANT_ITEMS" $ITEMS_GETTERS
ps_value "groups per batch" "$WANT_GROUPS" $GROUPS_GETTERS
ps_value "budgets per subscription" "$WANT_BUDGETS" $BUDGETS_GETTERS
ps_value "old-account service cap per window" "$WANT_CAP" $CAP_GETTERS
ps_value "subscription lead, epochs" "$WANT_LEAD" $LEAD_GETTERS

echo; echo "== 4. re-initialized onto the new ParametersStorage"
for n in $READERS; do
  a=$(hubAddr "$n")
  if [ -z "$a" ] || [ "$a" = "$ZERO" ]; then bad "$n: the Hub names no such contract"; continue; fi
  p=$(addr "$a" parametersStorage)
  if [ -z "$p" ]; then bad "$n ($a): no parametersStorage() getter"; else eq "$n.parametersStorage()" "$p" "$PS"; fi
done
for n in $EXTRA_READERS; do
  a=$(hubAddr "$n")
  if [ -z "$a" ] || [ "$a" = "$ZERO" ]; then warn "$n: the Hub names no such contract"; continue; fi
  p=$(addr "$a" parametersStorage)
  if [ -z "$p" ]; then echo "  ($n exposes no parametersStorage(); not a cached reader)"; else eq "$n.parametersStorage()" "$p" "$PS"; fi
done

echo; echo "== 5. the views the 10.2.1 node calls"
QIS=$(hubAddr QueryInferenceStorage); SSS=$(hubAddr ServiceSubscriptionsStorage); SSPS=$(hubAddr ServiceSpendingStorage)
BS=$(cast call "$QIS" 'batchState()(uint40,bool,uint8,uint16)' -r "$R" 2>/dev/null | awk '{print $1}' | tr '\n' ' ')
if [ -z "$BS" ]; then bad "QueryInferenceStorage.batchState() does not answer"; else
  set -- $BS
  eq "batchState().activation" "$1" "$E"; eq "batchState().isPaused" "$2" false
  eq "batchState().maxGroups" "$3" "$WANT_GROUPS"; eq "batchState().maxItems" "$4" "$WANT_ITEMS"
fi
eq "ServiceSubscriptionsStorage.maxBudgetsPerSubscription()" "$(cast call "$SSS" 'maxBudgetsPerSubscription()(uint8)' -r "$R" 2>/dev/null)" "$WANT_BUDGETS"
eq "ServiceSpendingStorage.effectiveBaseServiceCap()" "$(cast call "$SSPS" 'effectiveBaseServiceCap()(uint96)' -r "$R" 2>/dev/null | awk '{print $1}')" "$WANT_CAP"

echo; echo "== 6. activation"
eq "QueryInferenceStorage.activationEpoch() = the current epoch" "$(cast call "$QIS" 'activationEpoch()(uint40)' -r "$R" | awk '{print $1}')" "$E"
eq "QueryInferenceStorage.paused()" "$(cast call "$QIS" 'paused()(bool)' -r "$R")" false

echo; echo "== 7. replaced contracts and versions"
for n in PublishingConviction StakingV10 StakingKPI; do
  eq "the old $n left the Hub's contract set" "$(cast call "$HUB" 'isContract(address)(bool)' "$(tracked "$n")" -r "$R")" false
done
for n in ParametersStorage PublishingConviction StakingV10 StakingKPI ServiceSubscriptions ServiceSubscriptionsWallet \
  ServiceSubscriptionsStorage QueryInferenceSettlement QueryInferenceStorage ServiceSpendingStorage StakingV10Ledger \
  ConvictionWithdrawalStorage; do
  a=$(hubAddr "$n"); v=$(cast call "$a" 'version()(string)' -r "$R" 2>/dev/null | tr -d '"')
  want=$(printf '%s' "${EXPECT_VERSIONS:-}" | tr ',' '\n' | sed -n "s/^$n=//p")
  if [ -n "$want" ]; then eq "$n version" "$v" "$want"; else echo "  $n $a version $v"; fi
done

echo; echo "== summary: $PASS passed, $FAIL failed, $WARN warnings"
[ "$FAIL" -eq 0 ]
