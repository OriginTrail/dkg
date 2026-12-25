#!/usr/bin/env bash
# Bash 3.2. Observation errors retain the explicit legacy suite exit-1 adapter.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/devnet-observation-helpers.sh"

# Sharing operations. Caller supplies AUTH, DEVNET_DIR and check/fail functions.
# Loading this module does not initialize counters or change shell options.
# One read through the API, made the way a client that follows the route's
# contract makes it: the documented retryable 503 (read authority unavailable)
# is asked again after a growing wait, never sooner than its Retry-After, at
# most SHARING_READ_ATTEMPTS times in all (default 5, also the most the wait's
# bound allows). SHARING_RETRY_AFTER replaces the wait in a test. Each repeat
# appends a line to $SHARING_RETRY_LOG when that is set, so a suite can report
# how often its reads needed one. A read that is still unavailable after the
# last attempt is invalid evidence (2), and so is every other invalid answer,
# at once and without a repeat.
sharing_api_observe() {
  local port="$1" attempt=1 value status headers delay
  shift
  headers=$(mktemp "${TMPDIR:-/tmp}/dkg-observation-headers.XXXXXX") || return 2
  while :; do
    status=0
    value=$(DEVNET_CAPTURE_HEADERS="$headers" devnet_query_api_settling "http://127.0.0.1:$port" "$AUTH" "$@") || status=$?
    [ "$status" -eq 3 ] || break
    if [ "$attempt" -ge "${SHARING_READ_ATTEMPTS:-5}" ] \
      || ! delay=$(devnet_authority_retry_wait "$((attempt - 1))" "$headers"); then
      rm -f "$headers"
      echo '{"outcome":"INCONCLUSIVE","reason":"READ_AUTHORITY_STILL_SETTLING"}' >&2
      return 2
    fi
    [ -z "${SHARING_RETRY_LOG:-}" ] || printf '%s\n' "$port" >> "$SHARING_RETRY_LOG"
    attempt=$((attempt + 1))
    sleep "${SHARING_RETRY_AFTER:-$delay}"
  done
  rm -f "$headers"
  [ "$status" -eq 0 ] || return "$status"
  printf '%s\n' "$value"
}

# Bounded wait for a member to read at least <min>: port, attempts, min, then
# the sharing_api_observe arguments. It runs in the caller's shell and leaves
#   SHARING_WAIT_VALUE  the last valid number, empty when no read was valid
#   SHARING_WAIT_POLLS  the polls made
# Status 0: the threshold was reached. 1: the deadline passed on valid reads
# below it. 3: the deadline passed while read authority was still unavailable,
# which means no read was valid at all, or the last SHARING_SETTLING_TAIL polls
# (default 3, the route's Retry-After at one poll a second) all answered
# SETTLING. A single such answer in between is a retry, not an outcome. The
# caller keeps its message and its choice between a warning and a failure for
# status 1; status 3 never observed the member's state and is a failed step.
# Invalid evidence stops the suite, as for a single observation.
sharing_wait_for_count() {
  local port="$1" attempts="$2" min="$3" value status settling=0 i
  shift 3
  SHARING_WAIT_VALUE=""; SHARING_WAIT_POLLS=0
  for i in $(seq 1 "$attempts"); do
    SHARING_WAIT_POLLS=$i; status=0
    value=$(devnet_query_api_settling "http://127.0.0.1:$port" "$AUTH" "$@") || status=$?
    case "$status" in
      0) settling=0; SHARING_WAIT_VALUE="$value"
         if devnet_count_at_least "$value" "$min"; then return 0; fi ;;
      3) settling=$((settling + 1)) ;;
      *) devnet_observation_abort ;;
    esac
    sleep "${SHARING_WAIT_INTERVAL:-1}"
  done
  if [ -z "$SHARING_WAIT_VALUE" ] || [ "$settling" -ge "${SHARING_SETTLING_TAIL:-3}" ]; then return 3; fi
  return 1
}

# Run one bounded wait and report it: <warn|fail> for late data, what was read,
# the message when the threshold was reached, the message when the data was
# late, then the sharing_wait_for_count arguments. In both messages {value} and
# {polls} stand for the last valid number and the polls made. A wait that ended
# while read authority was still unavailable is a failed step for every caller,
# whatever it does about late data. Returns 0 only when the threshold was
# reached, so a caller can keep a flag: sharing_expect_count ... && SEEN=true.
sharing_expect_count() {
  local late_action="$1" what="$2" reached="$3" late="$4" status message
  shift 4
  case "$late_action" in warn|fail) ;; *) echo "INCONCLUSIVE: late action must be warn or fail" >&2; devnet_observation_abort ;; esac
  sharing_wait_for_count "$@"; status=$?
  case "$status" in
    0) message=$reached ;;
    3) fail "$what: read authority was still unavailable when the wait ended"; return 1 ;;
    *) message=$late ;;
  esac
  message=${message//\{value\}/$SHARING_WAIT_VALUE}
  message=${message//\{polls\}/$SHARING_WAIT_POLLS}
  if [ "$status" -eq 0 ]; then ok "$message"; return 0; fi
  "$late_action" "$message"
  return 1
}

sharing_storage_observe() {
  devnet_storage_query "$DEVNET_DIR" "$@"
}

# Legacy assertion adapter: invalid evidence aborts with suite exit 1.
# The same feature query must expose seeded owner data before peer absence.
sharing_storage_absence() {
  local description="$1" owner="$2" peer="$3" sparql="$4" binding="$5" owner_count peer_count
  owner_count=$(sharing_storage_observe "$owner" "$sparql" "$binding" rows) || devnet_observation_abort
  devnet_count_at_least "$owner_count" 1 || { fail "Owner storage control did not expose the seeded WM fact"; exit 1; }
  peer_count=$(sharing_storage_observe "$peer" "$sparql" "$binding" rows) || devnet_observation_abort
  check "$description" "$peer_count" "0"
}

sharing_wm_graphs_query() {
  printf '%s\n' "SELECT ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), \"$1\") && (CONTAINS(STR(?g), \"/assertion/\") || CONTAINS(STR(?g), \"/_working_memory/\"))) }"
}

sharing_owner_wm_control() {
  local port="$1" context="$2" query count
  query=$(sharing_wm_graphs_query "$context")
  count=$(sharing_storage_observe "$port" "$query" g rows) || devnet_observation_abort
  devnet_count_at_least "$count" 1 || { fail "Owner storage positive control is empty"; exit 1; }
}

sharing_excluded_swm() {
  local port="$1" context="$2" count
  count=$(sharing_api_observe "$port" 'SELECT ?s WHERE { ?s ?p ?o }' s rows "{\"contextGraphId\":\"$context\",\"view\":\"shared-working-memory\"}") || devnet_observation_abort
  check "Node 3 still has 0 SWM entities" "$count" "0"
}

# What the subscribe route answers this node: "refused" (403 that names the
# missing invitation), "unavailable" (the documented retryable authority 503),
# "subscribed", or the status and body of any other answer.
sharing_subscribe_answer() {
  local port="$1" context="$2"
  curl -sS --max-time 60 -w '\n%{http_code}' -X POST -H "Authorization: Bearer $AUTH" -H 'Content-Type: application/json' \
    -d "{\"contextGraphId\":\"$context\"}" "http://127.0.0.1:$port/api/context-graph/subscribe" | node -e '
    const text = require("fs").readFileSync(0, "utf8"), cut = text.lastIndexOf("\n");
    const status = text.slice(cut + 1), body = text.slice(0, cut);
    let answer = {}; try { answer = JSON.parse(body) ?? {}; } catch {}
    console.log(status === "403" && /not authorized to read|no agent authorized to read/.test(answer.error ?? "") ? "refused"
      : status === "503" && answer.code === "CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE" && answer.retryable === true ? "unavailable"
      : status === "200" && answer.subscribed === process.argv[1] ? "subscribed" : `HTTP ${status} ${body.slice(0, 200)}`);' "$context"
}

# 1 when the node lists a subscription to the context graph, else 0.
sharing_subscriptions() {
  curl -sS --max-time 30 -H "Authorization: Bearer $AUTH" "http://127.0.0.1:$1/api/context-graph/subscriptions" | node -e '
    const { subscriptions } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.log(subscriptions.filter((row) => row.contextGraphId === process.argv[1]).length);' "$2"
}

# A node that isn't a member asks to subscribe: label, owner port, its port,
# context graph, registered|unregistered, prefix of the seeded subjects.
# The chain settles who is a member of a registered graph, so the answer must
# become the 403. An unregistered graph has no record that an outsider's node
# could check: there the node may keep answering the authority 503, which
# gives no subscription either. In both cases nothing may stay behind.
sharing_subscribe_refused() {
  local label="$1" owner="$2" port="$3" context="$4" kind="$5" subjects="$6" answer="" i
  for i in $(seq 1 30); do
    answer=$(sharing_subscribe_answer "$port" "$context")
    [ "$kind:$answer" = registered:unavailable ] || break
    sleep "${SHARING_SUBSCRIBE_INTERVAL:-5}"
  done
  case "$kind:$answer" in
    *:refused) ok "$label is refused: its agent has no invitation" ;;
    unregistered:unavailable) ok "$label gets no subscription: its node can't confirm a membership" ;;
    *) fail "$label asked to subscribe without an invitation, last answer: $answer" ;;
  esac
  check "$label has no subscription" "$(sharing_subscriptions "$port" "$context")" "0"
  sharing_storage_absence "$label stores none of the graph's data" "$owner" "$port" \
    "SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), \"$subjects\")) }" s
}

# How many lines a node's log has now. Taken before a step, it separates the
# lines of that step from all earlier ones without comparing clock times.
sharing_log_mark() { wc -l < "$1" | tr -d ' '; }

# Print the first line after <mark> that matches: log file, mark, pattern.
# Waits SHARING_LOG_WAIT seconds (default 20); status 1 when none came. A log
# with fewer lines than the mark was started anew and is read from its top.
sharing_log_wait() {
  local file="$1" mark="$2" pattern="$3" hit i
  for i in $(seq 1 "${SHARING_LOG_WAIT:-20}"); do
    [ "$(sharing_log_mark "$file")" -ge "$mark" ] || mark=0
    hit=$(tail -n "+$((mark + 1))" "$file" | grep -E "$pattern" | sed -n 1p) || true
    if [ -n "$hit" ]; then printf '%s\n' "$hit"; return 0; fi
    sleep 1
  done
  return 1
}
