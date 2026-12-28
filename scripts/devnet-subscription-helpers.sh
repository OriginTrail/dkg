#!/usr/bin/env bash
_devnet_subscription() {
  local helper
  helper="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/qa/devnet-subscription.mjs" || return 1
  TOKEN="$TOKEN" DKG_SUBSCRIBE_MAXTIME="${DKG_SUBSCRIBE_MAXTIME:-}" \
    DKG_OBSERVATION_MAXTIME="${DKG_OBSERVATION_MAXTIME:-}" node "$helper" "$@"
}

devnet_expect_refusal() { _devnet_subscription refusal "$1" "$2" --timeout-seconds "$3" --interval-seconds "$4"; }
devnet_approved_catchup() { _devnet_subscription approved "$1" "$2" --polls "${3:-90}" --interval-seconds "${4:-3}"; }
