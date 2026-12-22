#!/usr/bin/env bash
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/devnet-observation-helpers.sh"

# A display message alone cannot establish either a refusal or a retry.
devnet_subscription_outcome() {
  local node="$1" graph="$2" body response outcome
  body=$(python3 -c 'import json,sys; print(json.dumps({"contextGraphId": sys.argv[1]}))' "$graph") || return 1
  response=$(DKG_OBSERVATION_MAXTIME="${DKG_SUBSCRIBE_MAXTIME:-150}" devnet_capture -X POST "$node/api/context-graph/subscribe" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "$body") || return 1
  outcome=$(printf '%s' "$response" | python3 -c '
import sys, json, re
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
elif status == "403" and set(result) == {"error"} and (
        result["error"] == "This node has no agent authorized to read this project. Ask the curator to invite an agent first."
        or re.fullmatch(r"Your agent \(0x[0-9a-fA-F]{40}\) is not authorized to read this project\. Ask the curator to invite you first\.", str(result["error"]))):
    print("check-release")
elif status == "503" and code == "CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE" and "subscribed" not in result:
    print("retry")
else:
    sys.exit("Unexpected subscription response (HTTP " + status + ")")
' "$graph") || return 1
  if [ "$outcome" = check-release ]; then
    # An unreleased build can still report 10.2.2. Only the tagged daemon
    # gets the pre-code exception, after matching its exact refusal body.
    response=$(devnet_capture "$node/api/status" -H "Authorization: Bearer $TOKEN") || return 1
    printf '%s' "$response" | python3 -c '
import sys,json
if sys.stdin.readline().strip() != "0" or sys.stdin.readline().strip() != "200":
    sys.exit("Could not verify daemon release")
d=json.load(sys.stdin)
if d.get("version") != "10.2.2" or d.get("commit") != "53646b80c47a1041b10b8b773c196bc48146b62e":
    sys.exit("Unconfirmed legacy subscription refusal")
print("denied")
'
  else
    printf '%s\n' "$outcome"
  fi
}

# Emit the observed state followed by the matching completed job when approved.
# Exit 2 for temporary poll failures. Only approved jobs may be replaced.
devnet_read_catchup() {
  local node="$1" graph="$2" job="$3" remaining="$4" mode="$5" response
  set -- -G "$node/api/sync/catchup-status" -H "Authorization: Bearer $TOKEN" --data-urlencode "contextGraphId=$graph"
  if [ -n "$job" ]; then set -- "$@" --data-urlencode "jobId=$job"; fi
  response=$(DKG_OBSERVATION_MAXTIME="$remaining" devnet_capture "$@") || return 1
  printf '%s' "$response" | python3 -c '
import json,sys
ec=sys.stdin.readline().strip()
http=sys.stdin.readline().strip()
graph, job, mode=sys.argv[1:]
if ec in ("6","7","18","28","52","55","56") or (ec=="0" and http in ("408","429","502","503","504")):
    sys.exit(2)
if ec == "0" and http == "404" and job and mode == "approved":
    if json.load(sys.stdin) == {"error": f"Catch-up job \"{job}\" not found"}:
        print("missing")
        sys.exit(0)
if ec != "0" or http != "200":
    sys.exit(f"Catch-up poll failed (curl {ec}, HTTP {http})")
d=json.load(sys.stdin)
if not isinstance(d,dict) or d.get("contextGraphId") != graph or (job and d.get("jobId") != job):
    sys.exit("Catch-up did not match the requested graph and job")
status=d.get("jobStatus", d.get("status"))
if mode == "approved":
    if status not in ("done", "queued", "running", "failed", "unreachable", "partial", "deferred"):
        sys.exit(f"Unexpected approved catch-up status: {status}")
    print(status)
    if status == "done":
        print(json.dumps({**d, "status": status}))
    sys.exit(0)
result=d.get("result") or {}
counts=[result.get(k) for k in ("dataSynced", "sharedMemorySynced")]
zero=all(type(n) is int and n == 0 for n in counts)
if status in ("denied","deferred","unreachable") and zero:
    print(status)
elif status in ("queued","running") and all(n is None or (type(n) is int and n == 0) for n in counts):
    print("waiting")
else:
    sys.exit(f"Catch-up {status} (dataSynced={counts[0]}, sharedMemorySynced={counts[1]})")
' "$graph" "$job" "$mode"
}

devnet_poll_clock() { echo "$SECONDS"; }

devnet_check_catchup_denied() {
  local node="$1" graph="$2" job="$3" timeout="$4" interval="$5" verdict remaining
  local until=$(( $(devnet_poll_clock) + timeout ))
  while :; do
    remaining=$(( until - $(devnet_poll_clock) ))
    (( remaining > 0 )) || break
    if verdict=$(devnet_read_catchup "$node" "$graph" "$job" "$remaining" refusal); then
      :
    else
      [ "$?" -eq 2 ] || return 1
      verdict=waiting
    fi
    case "$verdict" in
      denied) return 0 ;;
      deferred|unreachable) return 2 ;;
      waiting)
        remaining=$(( until - $(devnet_poll_clock) ))
        (( remaining > 0 )) || break
        sleep "$(( interval < remaining ? interval : remaining ))" ;;
      *) return 1 ;;
    esac
  done
  echo "Timed out waiting for catch-up denial on $node" >&2
  return 1
}

# Initial approved admission waits for the finalized authority index.
devnet_expect_subscription() {
  local node="$1" graph="$2" attempts="${3:-30}" attempt outcome
  for attempt in $(seq 1 "$attempts"); do
    outcome=$(devnet_subscription_outcome "$node" "$graph") || return 1
    case "$outcome" in
      subscribed) return 0 ;;
      subscribed:?*) printf '%s' "${outcome#subscribed:}"; return 0 ;;
      retry) if [ "$attempt" -lt "$attempts" ]; then sleep 5; fi ;;
      *) echo "Expected subscribed on $node, observed $outcome" >&2; return 1 ;;
    esac
  done
  echo "Subscription retries exhausted on $node after $attempts attempts (authority unavailable)" >&2
  return 2
}

devnet_expect_refusal() {
  local node="$1" graph="$2" timeout="$3" interval="$4" attempt outcome
  for attempt in $(seq 1 30); do
    outcome=$(devnet_subscription_outcome "$node" "$graph") || return 1
    case "$outcome" in
      denied) return 0 ;;
      retry) outcome="authority unavailable" ;;
      subscribed:?*)
        if devnet_check_catchup_denied "$node" "$graph" "${outcome#subscribed:}" "$timeout" "$interval"; then
          return 0
        else
          [ "$?" -eq 2 ] || return 1
        fi
        outcome="catch-up deferred or unreachable" ;;
      *) echo "Expected denial or catch-up job on $node, observed $outcome" >&2; return 1 ;;
    esac
    if [ "$attempt" -lt 30 ]; then sleep 5; fi
  done
  echo "Subscription retries exhausted on $node after 30 attempts ($outcome)" >&2
  return 2
}

# Return the completed job for the invite script's historical asset checks.
devnet_approved_catchup() {
  local node="$1" graph="$2" polls="${3:-90}" interval="${4:-3}"
  local attempt response state next replacements=0 job
  job=$(devnet_expect_subscription "$node" "$graph") || return $?
  for attempt in $(seq 1 "$polls"); do
    if response=$(devnet_read_catchup "$node" "$graph" "$job" 30 approved); then
      state=${response%%$'\n'*}
      case "$state" in
        done) printf '%s' "${response#*$'\n'}"; return 0 ;;
        queued|running) ;;
        missing|failed|unreachable|partial|deferred)
          [ "$replacements" -lt 3 ] || { echo "Approved catch-up kept failing" >&2; return 1; }
          replacements=$((replacements + 1))
          next=$(devnet_subscription_outcome "$node" "$graph") || return 1
          case "$next" in
            subscribed:?*) job="${next#subscribed:}" ;;
            retry) ;; # Keep the pinned job during authority outages.
            *) echo "Expected a replacement job, observed $next" >&2; return 1 ;;
          esac ;;
        *) return 1 ;;
      esac
    else
      [ "$?" -eq 2 ] || return 1
    fi
    if [ "$attempt" -lt "$polls" ]; then sleep "$interval"; fi
  done
  echo "Approved catch-up did not finish within $polls polls" >&2
  return 1
}
