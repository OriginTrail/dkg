#!/usr/bin/env bash
# Share and observation functions, supplied with the devnet helpers by the caller.
# Print the acceptance time after a successful share, or a failure description.
share_shape() {
  local author="$1" cg="$2" sub="$3" key="$4" name="$5" subject="$6"
  local body answer code job state job_view started shared_at
  body="$(shapes body "$key" "$cg" "$name" "$subject" "$sub")" || { printf '%s' 'could not build the request'; return 1; }
  answer="$(api "$author" POST /api/knowledge-assets "$body")"; code="$(code_of "$answer")"
  if [ "$code" != "200" ] && [ "$code" != "201" ]; then
    printf '%s' "the author refused the asset: HTTP $code $(body_of "$answer" | head -c 300)"; return 1
  fi
  body="$(json '{ contextGraphId: a[0], entities: "all", ...(a[1] ? { subGraphName: a[1] } : {}) }' "$cg" "$sub")" || { printf '%s' 'could not build the request'; return 1; }
  # A node whose store is busy answers 503 before it knows (docs/build/async-jobs.md):
  # with a job id the job may run, so it is followed and the share is not sent
  # again; "not_admitted" says that there is no job, so the share is sent again.
  started="$(date +%s)"; job=""
  while :; do
    answer="$(api "$author" POST "/api/knowledge-assets/$name/swm/share-async" "$body")"; code="$(code_of "$answer")"
    case "$code:$(shapes admission "$code" "$(body_of "$answer")")" in
      200:admitted|503:indeterminate) job="$(field "$(body_of "$answer")" jobId)"; break ;;
      409:admitted) job="$(field "$(body_of "$answer")" existingJobId)"; break ;;
      503:not_admitted) [ $(( $(date +%s) - started )) -lt "$JOB_SECS" ] || break; sleep 2 ;;
      *) break ;;
    esac
  done
  if [ -z "$job" ]; then
    printf '%s' "the share was not accepted: HTTP $code $(body_of "$answer" | head -c 300)"; return 1
  fi
  shared_at="$(date +%s)"; state="queued"; job_view=""
  while [ $(( $(date +%s) - shared_at )) -lt "$JOB_SECS" ]; do
    job_view="$(body_of "$(api "$author" GET "/api/knowledge-assets/swm/share-jobs/$job")")"
    state="$(field "$job_view" state)"
    case "$state" in succeeded|failed) break ;; esac
    sleep 1
  done
  if [ "$state" != "succeeded" ]; then
    printf '%s' "the share job ended '$state' after $(( $(date +%s) - shared_at ))s: $(field "$job_view" lastError | head -c 300)"
    return 1
  fi

  printf '%s' "$shared_at"
}

# One read. Preserve the checker's distinct "different value" exit status.
observe_shape() {
  local n="$1" sparql="$2" scope="$3" key="$4" prefix="$5" rows
  rows="$(devnet_query_api_settling "http://127.0.0.1:$(node_port "$n")" "$AUTH" "$sparql" o bindings "$scope" 2>/dev/null)" || return 1
  printf '%s' "$rows" | shapes check "$key" "$prefix"
}

# share_and_expect <label> <author> <context graph> <sub-graph or ""> <key> <receivers...>
share_and_expect() {
  local label="$1" author="$2" cg="$3" sub="$4" key="$5"; shift 5
  local receivers="$*" where="root" name subject started shared_at
  [ -z "$sub" ] || where="sub-graph"
  local identity="${STAMP}:${label}:${where}:${key}"
  name="$(printf 'i3198-%s' "${identity//:/-}" | tr 'A-Z' 'a-z')"
  subject="urn:issue3198:${identity}"
  local what="$label author $(store_label "$author"), $where, $key ($(shapes describe "$key"))"

  if ! shared_at="$(share_shape "$author" "$cg" "$sub" "$key" "$name" "$subject")"; then
    bad "$what: $shared_at"
    return 0
  fi

  # The author itself, then every receiver, until all hold it or the time is up.
  local sparql scope prefix pending still n status verdict arrived="" missing="" different=""
  sparql="SELECT ?g ?p ?o WHERE { GRAPH ?g { <$subject> ?p ?o } }"
  scope="$(json '{ contextGraphId: a[0], includeContextGraphPartitions: true }' "$cg")"
  prefix="did:dkg:context-graph:$cg/${sub:+$sub/}_shared_memory"
  pending="$author $receivers"; started="$(date +%s)"
  while :; do
    still=""
    for n in $pending; do
      status=0
      verdict="$(observe_shape "$n" "$sparql" "$scope" "$key" "$prefix")" || status=$?
      case "$status" in
        0) arrived="$arrived node$n:$(( $(date +%s) - shared_at ))s" ;;
        4) different="$different $(store_label "$n"): ${verdict#different }." ;;
        *) still="$still $n" ;;
      esac
    done
    pending="$still"
    [ -n "$pending" ] || break
    [ $(( $(date +%s) - started )) -lt "$ARRIVAL_SECS" ] || break
    sleep 2
  done
  # A node that missed an asset of this battery usually misses the ones after
  # it too. The report names the first one, which is the one to look at.
  local earlier
  for n in $pending; do
    earlier="$(printf '%s\n' "$MISSED_FIRST" | awk -v node="$n" '$1 == node { print $2; exit }')"
    if [ -n "$earlier" ]; then missing="$missing $(store_label "$n") [first missed: $earlier]"
    else missing="$missing $(store_label "$n")"; MISSED_FIRST="$MISSED_FIRST
$n $key"; fi
  done
  if [ -z "$missing" ] && [ -z "$different" ]; then
    ok "$what: in shared memory on every node after$arrived"
  else
    bad "$what:${missing:+ NOT in shared memory ${ARRIVAL_SECS}s after the share job finished on$missing.}${different:+ Another value on$different}${arrived:+ Arrived:$arrived}"
  fi
}
