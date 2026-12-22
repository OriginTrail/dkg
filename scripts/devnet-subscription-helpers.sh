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
    job=(result.get("catchup") or {}).get("jobId")
    if job is not None and (not isinstance(job,str) or not job or any(c.isspace() for c in job)):
        sys.exit("Invalid catch-up job ID")
    print("subscribed:" + job if job else "subscribed")
elif status == "403" and code == "CONTEXT_GRAPH_READ_DENIED" and "subscribed" not in result:
    print("denied")
elif status == "503" and code == "CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE" and "subscribed" not in result:
    print("retry")
else:
    sys.exit("Unexpected subscription response (HTTP " + status + ")")
' "$graph"
}

# A denial or deferral requires affirmative evidence of zero transfer.
devnet_catchup_verdict() {
  python3 -c '
import sys,json
d=json.load(sys.stdin)
if d.get("contextGraphId") != sys.argv[1] or d.get("jobId") != sys.argv[2]:
    sys.exit("Catch-up did not match the requested graph and job")
status=d.get("jobStatus", d.get("status"))
result=d.get("result") or {}
counts=[result.get(k) for k in ("dataSynced", "sharedMemorySynced")]
zero=all(type(n) is int and n == 0 for n in counts)
if status in ("denied","deferred","unreachable") and zero:
    print(status)
elif status in ("queued","running") and all(n is None or (type(n) is int and n == 0) for n in counts):
    print("waiting")
else:
    sys.exit(f"Catch-up {status} (dataSynced={counts[0]}, sharedMemorySynced={counts[1]})")
' "$1" "$2"
}

devnet_check_catchup_denied() {
  local node="$1" graph="$2" job="$3" timeout="$4" interval="$5" response verdict remaining
  local until=$((SECONDS + timeout))
  while :; do
    remaining=$((until - SECONDS))
    (( remaining > 0 )) || break
    response=$(curl -fsS --max-time "$remaining" -G "$node/api/sync/catchup-status" \
      -H "Authorization: Bearer $TOKEN" --data-urlencode "contextGraphId=$graph" --data-urlencode "jobId=$job") || return 1
    verdict=$(printf '%s' "$response" | devnet_catchup_verdict "$graph" "$job") || return 1
    case "$verdict" in
      denied) return 0 ;;
      deferred|unreachable) return 2 ;;
      waiting) sleep "$interval" ;;
      *) return 1 ;;
    esac
  done
  echo "Timed out waiting for catch-up denial on $node" >&2
  return 1
}

# Print the optional job ID only for successful membership. Exit 2 is
# reserved for a transient outcome after the caller's attempt budget.
devnet_wait_subscription() {
  local node="$1" graph="$2" wanted="$3" attempts="$4" timeout="$5" interval="$6" outcome attempt rc
  for attempt in $(seq 1 "$attempts"); do
    outcome=$(devnet_subscription_outcome "$node" "$graph") || return 1
    case "$wanted/$outcome" in
      subscribed/subscribed|denied/denied) return 0 ;;
      subscribed/subscribed:?*) printf '%s' "${outcome#subscribed:}"; return 0 ;;
      */retry) outcome="authority unavailable" ;;
      denied/subscribed:?*)
        if devnet_check_catchup_denied "$node" "$graph" "${outcome#subscribed:}" "$timeout" "$interval"; then
          return 0
        else
          rc=$?
        fi
        [ "$rc" -eq 2 ] || return 1
        outcome="catch-up deferred or unreachable" ;;
      denied/*) echo "Expected denial or catch-up job on $node, observed $outcome" >&2; return 1 ;;
      *) echo "Expected subscribed on $node, observed $outcome" >&2; return 1 ;;
    esac
    if [ "$attempt" -lt "$attempts" ]; then sleep 5; fi
  done
  echo "Subscription retries exhausted on $node after $attempts attempts ($outcome)" >&2
  return 2
}

devnet_expect_subscription() { devnet_wait_subscription "$1" "$2" subscribed "${3:-30}" 0 0; }
devnet_expect_refusal() { devnet_wait_subscription "$1" "$2" denied 30 "$3" "$4"; }
