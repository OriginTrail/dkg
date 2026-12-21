#!/usr/bin/env bash
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/devnet-observation-helpers.sh"

# A display message alone cannot establish either a refusal or a retry.
devnet_subscription_outcome() {
  local node="$1" graph="$2" body response
  body=$(python3 -c 'import json,sys; print(json.dumps({"contextGraphId": sys.argv[1]}))' "$graph") || return 1
  response=$(DKG_OBSERVATION_MAXTIME="${DKG_SUBSCRIBE_MAXTIME:-150}" devnet_capture -X POST "$node/api/context-graph/subscribe" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "$body") || return 1
  printf '%s' "$response" | python3 -c '
import sys, json
if sys.stdin.readline().strip() != "0":
    sys.exit("Subscription transport failed")
status = sys.stdin.readline().strip()
payload = sys.stdin.read()
try:
    result = json.loads(payload)
except ValueError:
    sys.exit("Subscription returned invalid JSON")
if not isinstance(result, dict):
    sys.exit("Subscription returned an invalid body")
code = result.get("code")
if status == "200" and result.get("subscribed") == sys.argv[1] and code is None and "error" not in result:
    print("subscribed")
elif status == "403" and code == "CONTEXT_GRAPH_READ_DENIED" and "subscribed" not in result:
    print("denied")
elif status == "503" and code == "CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE" and "subscribed" not in result:
    print("retry")
else:
    sys.exit("Unexpected subscription response (HTTP " + status + ")")
' "$graph"
}

# Retry only authority unavailability. A subscribed caller expecting a refusal
# must still observe a denied catch-up with zero transferred rows.
devnet_wait_subscription() {
  local node="$1" graph="$2" expected="$3" check="${4:-}" outcome attempt
  for attempt in $(seq 1 30); do
    outcome=$(devnet_subscription_outcome "$node" "$graph") || return 1
    case "$outcome" in
      "$expected") return 0 ;;
      retry)
        [ "$attempt" -lt 30 ] || return 1
        sleep 5 ;;
      subscribed)
        [ "$expected" = denied ] && [ -n "$check" ] || return 1
        "$check" "$node" "$graph"
        return $? ;;
      *) return 1 ;;
    esac
  done
  return 1
}
