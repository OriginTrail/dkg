#!/usr/bin/env bash
_devnet_subscription() {
  local helper
  helper="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/qa/devnet-subscription.mjs" || return 1
  TOKEN="$TOKEN" DKG_SUBSCRIBE_MAXTIME="${DKG_SUBSCRIBE_MAXTIME:-150}" \
    DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-30}" node "$helper" "$@"
}

devnet_expect_refusal() { _devnet_subscription refusal "$1" "$2" "$3" "$4"; }
devnet_reject_flow_refusal() { devnet_expect_refusal "$1" "$2" 150 1.5; }
devnet_approved_catchup() { _devnet_subscription approved "$1" "$2" "${3:-90}" "${4:-3}"; }
