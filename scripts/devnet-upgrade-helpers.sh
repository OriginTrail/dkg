#!/usr/bin/env bash
#
# devnet-upgrade-helpers.sh: the writes and node-side reads of
# scripts/devnet-test-upgrade.sh. SOURCE it after devnet-lib.sh and
# devnet-update-helpers.sh. Uses say(), SCHEMA_NAME and UPDATE_WAIT_S of the
# script. A helper that fails returns 1 and says why in LAST_ERROR; the two whose
# output is captured, and which therefore run in a subshell, print it as well.

quads_json() { # <subject> <value> -> one schema:name quad as a JSON array
  SUBJECT="$1" VALUE="$2" PREDICATE="$SCHEMA_NAME" node -e '
    process.stdout.write(JSON.stringify([{ subject: process.env.SUBJECT, predicate: process.env.PREDICATE,
      object: JSON.stringify(process.env.VALUE), graph: "" }]))'
}

LAST_ERROR=""
created() { case "$1" in 200|201) return 0 ;; *) return 1 ;; esac; }   # POST /api/knowledge-assets answers 201
# create_graph <node> <id> <title> <accessPolicy> <publishPolicy> [allowedAgents JSON] -> 0 when registered
create_graph() {
  local body response
  body="$(ID="$2" TITLE="$3" ACCESS="$4" PUBLISH="$5" ALLOWED="${6:-}" node -e '
    const e = process.env;
    process.stdout.write(JSON.stringify({ id: e.ID, name: e.TITLE, accessPolicy: Number(e.ACCESS), publishPolicy: Number(e.PUBLISH),
      ...(e.ALLOWED ? { allowedAgents: JSON.parse(e.ALLOWED) } : {}), register: true }))')"
  response="$(api "$1" POST /api/context-graph/create "$body")"
  if [ "$(code_of "$response")" = "200" ] && [ -n "$(field "$(body_of "$response")" onChainId)" ]; then return 0; fi
  LAST_ERROR="HTTP $(code_of "$response"): $(body_of "$response" | head -c 400)"
  return 1
}

# subscribe <node> <graph>: the node's own subscription, shared memory included.
# The route answers a retryable 503 while the node's view of the chain catches up.
subscribe() {
  local body response i
  body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID, includeSharedMemory: true }))')"
  for i in $(seq 1 30); do
    response="$(api "$1" POST /api/context-graph/subscribe "$body")"
    if [ "$(code_of "$response")" = "200" ] && [ "$(field "$(body_of "$response")" subscribed)" = "$2" ]; then return 0; fi
    sleep 4
  done
  LAST_ERROR="HTTP $(code_of "$response"): $(body_of "$response" | head -c 400)"
  return 1
}

# share_asset <node> <graph> <asset name> <subject> <value>: create, seal and share (shared memory).
share_asset() {
  local body response answer share_body attempt
  body="$(ID="$2" NAME="$3" QUADS="$(quads_json "$4" "$5")" node -e '
    const e = process.env;
    process.stdout.write(JSON.stringify({ contextGraphId: e.ID, name: e.NAME, quads: JSON.parse(e.QUADS), finalize: true, alsoShareSwm: true }))')"
  response="$(api "$1" POST /api/knowledge-assets "$body")"
  answer="$(body_of "$response")"
  if created "$(code_of "$response")" && [ "$(field "$answer" swmShared)" = "true" ]; then return 0; fi
  # Created and sealed, but the share did not complete: the share step can be
  # asked again by name (the create cannot). The other devnet suites retry it
  # the same way (devnet_create_shared_ka); here every retry is printed.
  if [ "$(field "$answer" created)" = "true" ] && [ "$(field "$answer" status)" = "wm-sealed" ]; then
    share_body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID }))')"
    for attempt in 1 2 3; do
      say "  share of '$3' on node $1 did not complete ($(printf '%s' "$answer" | head -c 200)); asking again ($attempt of 3)"
      sleep $((attempt * 2))
      response="$(api "$1" POST "/api/knowledge-assets/$3/swm/share" "$share_body")"
      answer="$(body_of "$response")"
      if [ "$(code_of "$response")" = "200" ] && [ "$(field "$answer" swmShared)" = "true" ]; then return 0; fi
    done
  fi
  LAST_ERROR="HTTP $(code_of "$response"): $(printf '%s' "$answer" | head -c 400)"
  return 1
}

# publish_asset <node> <graph> <asset name> -> prints the asset id; 0 only for a confirmed publication.
publish_asset() {
  local body response answer
  body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID, options: { clearAfter: false } }))')"
  response="$(api "$1" POST "/api/knowledge-assets/$3/vm/publish" "$body")"
  answer="$(body_of "$response")"
  if [ "$(code_of "$response")" = "200" ] && [ "$(field "$answer" status)" = "confirmed" ] && [ -n "$(field "$answer" kaId)" ]; then
    field "$answer" kaId
    return 0
  fi
  LAST_ERROR="HTTP $(code_of "$response"): $(printf '%s' "$answer" | head -c 400)"
  echo "[upgrade]     $LAST_ERROR" >&2
  return 1
}

# update_asset <node> <graph> <asset id> <subject> <value>: owner-sealed update of a published asset.
# A Core that has not promoted the version being replaced yet declines to
# acknowledge its update as temporarily unavailable, and without a quorum the
# update fails before anything reaches the chain. That is the answer a client
# is meant to repeat, so the update is asked again for up to UPDATE_WAIT_S
# seconds, and every repeat is printed.
update_asset() {
  local body response answer began attempt=0
  began=$(date +%s)
  while :; do
    attempt=$((attempt + 1))
    body="$(build_update_body "$1" "$3" "$2" "$(quads_json "$4" "$5")")" || { LAST_ERROR="could not seal the update of asset $3 (owner key or chain read)"; return 1; }
    response="$(api "$1" POST /api/update "$body")"
    answer="$(body_of "$response")"
    if [ "$(code_of "$response")" = "200" ] && [ "$(field "$answer" status)" = "confirmed" ] && [ "$(field "$answer" kaId)" = "$3" ]; then
      [ "$attempt" -eq 1 ] || say "  the update of asset $3 on node $1 was confirmed at attempt $attempt, $(( $(date +%s) - began ))s after the first"
      return 0
    fi
    case "$answer" in *CORE_TEMPORARILY_UNAVAILABLE*) : ;; *) break ;; esac
    [ $(( $(date +%s) - began )) -lt "$UPDATE_WAIT_S" ] || break
    say "  Cores declined the update of asset $3 on node $1 as temporarily unavailable (attempt $attempt): $(printf '%s' "$answer" | head -c 260); asking again"
    sleep 5
  done
  LAST_ERROR="HTTP $(code_of "$response") at attempt $attempt: $(printf '%s' "$answer" | head -c 400)"
  return 1
}

# queue_publication <node> <graph> <asset name> -> prints the job id of a queued (asynchronous) publication.
queue_publication() {
  local body response answer
  body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID }))')"
  response="$(api "$1" POST "/api/knowledge-assets/$3/vm/publish-async" "$body")"
  answer="$(body_of "$response")"
  if [ "$(code_of "$response")" = "202" ] && [ -n "$(field "$answer" jobId)" ]; then
    field "$answer" jobId
    return 0
  fi
  LAST_ERROR="HTTP $(code_of "$response"): $(printf '%s' "$answer" | head -c 400)"
  echo "[upgrade]     $LAST_ERROR" >&2
  return 1
}

# job_status <node> <job id> -> prints the status the node holds for a queued publication ("" when it has none).
job_status() {
  local response
  response="$(api "$1" GET "/api/publisher/job?id=$2")"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; printf ''; return 1; }
  field "$(body_of "$response")" job.status
}

# wait_job_finalized <node> <job id> <seconds>: 0 when the queued publication is finalized; a failed job ends the wait.
wait_job_finalized() {
  local i status=""
  for i in $(seq 1 "$(( $3 / 2 ))"); do
    status="$(job_status "$1" "$2")"
    case "$status" in
      finalized) return 0 ;;
      failed) break ;;
    esac
    sleep 2
  done
  LAST_ERROR="queued publication $2 is '${status:-unknown}' after ${3}s"
  return 1
}

# draft_asset <node> <graph> <asset name> <subject> <value>: a working-memory draft, not sealed, not shared.
draft_asset() {
  local response
  response="$(api "$1" POST /api/knowledge-assets "$(ID="$2" NAME="$3" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID, name: process.env.NAME }))')")"
  created "$(code_of "$response")" || { LAST_ERROR="create: HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
  response="$(api "$1" POST "/api/knowledge-assets/$3/wm/write" "$(ID="$2" QUADS="$(quads_json "$4" "$5")" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID, quads: JSON.parse(process.env.QUADS) }))')")"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="write: HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
}

# draft_holds <node> <graph> <asset name> <value>: 0 when the draft still reads back with its value.
draft_holds() {
  local response encoded
  encoded="$(ID="$2" node -e 'process.stdout.write(encodeURIComponent(process.env.ID))')"
  response="$(api "$1" GET "/api/knowledge-assets/$3/wm/quads?contextGraphId=$encoded")"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
  if BODY="$(body_of "$response")" VALUE="$4" node -e '
    const answer = JSON.parse(process.env.BODY);
    const quads = Array.isArray(answer) ? answer : (answer.quads ?? []);
    process.exit(quads.some((quad) => String(quad.object ?? "").includes(process.env.VALUE)) ? 0 : 1);' 2>/dev/null; then return 0; fi
  LAST_ERROR="the draft does not read back with its value: $(body_of "$response" | head -c 300)"
  return 1
}

# share_draft <node> <graph> <asset name>: seal a draft and share it.
share_draft() {
  local body response
  body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({ contextGraphId: process.env.ID }))')"
  response="$(api "$1" POST "/api/knowledge-assets/$3/wm/finalize" "$body")"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="finalize: HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
  response="$(api "$1" POST "/api/knowledge-assets/$3/swm/share" "$body")"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="share: HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
}

# subscribed <node> <graph>: 0 when the node lists an active subscription to the graph.
subscribed() {
  local response
  response="$(api "$1" GET /api/context-graph/subscriptions)"
  [ "$(code_of "$response")" = "200" ] || { LAST_ERROR="HTTP $(code_of "$response"): $(body_of "$response" | head -c 300)"; return 1; }
  if BODY="$(body_of "$response")" ID="$2" node -e '
    const rows = JSON.parse(process.env.BODY).subscriptions ?? [];
    process.exit(rows.some((row) => row.contextGraphId === process.env.ID && row.subscribed === true) ? 0 : 1);' 2>/dev/null; then return 0; fi
  LAST_ERROR="the graph is not among the node's active subscriptions"
  return 1
}
