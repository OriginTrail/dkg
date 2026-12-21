#!/usr/bin/env bash
# A display message alone cannot establish either a refusal or a retry.
devnet_subscription_outcome() {
  local node="$1" graph="$2" body response
  body=$(python3 -c 'import json,sys; print(json.dumps({"contextGraphId": sys.argv[1]}))' "$graph") || return 1
  response=$(curl -sS --max-time 30 -w '\n%{http_code}' -X POST "$node/api/context-graph/subscribe" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "$body") || return 1
  printf '%s' "$response" | python3 -c '
import sys, json
payload, _, status = sys.stdin.read().rpartition("\n")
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
