#!/usr/bin/env bash
# One job of the workflow "Network tests" (.github/workflows/network-tests.yml), on a fresh Linux machine of GitHub:
#   start   wait for Docker, fetch the stores' images, start a six-node devnet; fails unless nodes 3 and 4 use Blazegraph
#   run     run the job's suites through scripts/devnet-comprehensive.sh
# A job whose plan says "network": "none" starts no devnet, and its suite runs without that script, which needs one.
# The DEVNET_* settings, JOB (the job's plan) and NETWORK_WORK (raw output, which is never uploaded) come from the workflow.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT" || exit 2
: "${NETWORK_WORK:?}" "${JOB:?}"
mkdir -p "$NETWORK_WORK/results"

# The external Oxigraph of nodes 5 and 6 (0.5.11), under the name devnet.sh looks for.
OXIGRAPH_IMAGE="oxigraph/oxigraph@sha256:7532c1f9aa5f28c0dc6a4243198f7f6144017fab7429bf6c164a89fec9411767"

masked() { node "$REPO_ROOT/scripts/devnet-network-job.mjs" mask; }
give_up() { echo "$1" > "$NETWORK_WORK/problem.txt"; echo "::error::$1"; exit 1; }

NETWORK=$(node -p 'const { network } = JSON.parse(process.env.JOB); network === "none" ? "none" : "devnet"') || exit 2
# The settings that this job's network needs besides the usual ones. Suites that restart a node need them, too.
while IFS= read -r setting; do [ -z "$setting" ] || export "${setting?}"; done <<EOF
$([ "$NETWORK" = none ] || node -e 'for (const [name, value] of Object.entries(JSON.parse(process.env.JOB).network ?? {})) console.log(`${name}=${value}`)')
EOF

# devnet.sh builds the older nodes from the tag in DEVNET_PREV_VERSION. The checkout has no tags.
previous_release() {
  local tags
  tags=$(git ls-remote --tags --refs origin 'v*' | sed 's#.*refs/tags/##') || return 1
  DEVNET_PREV_VERSION=$(node scripts/lib/qa/devnet-suites.mjs previous-release <<< "$tags") || return 1
  git fetch --quiet --depth 1 origin "refs/tags/$DEVNET_PREV_VERSION:refs/tags/$DEVNET_PREV_VERSION" || return 1
  export DEVNET_PREV_VERSION
  echo "DEVNET_PREV_VERSION=$DEVNET_PREV_VERSION" >> "${GITHUB_ENV:-/dev/null}"
}

pull() {
  local attempt
  for attempt in 1 2 3; do docker pull --quiet "$1" && return 0; sleep $((attempt * 10)); done
  return 1
}

start() {
  local i token docker_up=false blazegraph_image
  if [ "$NETWORK" = none ]; then echo "This suite starts its own nodes."; return; fi
  command -v lsof > /dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq lsof; } || give_up "lsof could not be installed"
  # A machine that has just started can need more than the three seconds devnet.sh gives Docker.
  for i in $(seq 1 40); do timeout 10 docker info > /dev/null 2>&1 && { docker_up=true; break; }; sleep 3; done
  [ "$docker_up" = true ] || give_up "Docker did not answer"
  blazegraph_image=$(node packages/cli/blazegraph-image-metadata.cjs blazegraph-image.json image) || give_up "the name of the Blazegraph image could not be read"
  pull "$blazegraph_image" || give_up "the Blazegraph image could not be fetched"
  bash .github/names/war.sh "$blazegraph_image" /tmp/names || give_up "the reporting class could not be built"
  { pull "$OXIGRAPH_IMAGE" && docker tag "$OXIGRAPH_IMAGE" oxigraph/oxigraph:latest; } || give_up "the Oxigraph image could not be fetched"

  case "${DEVNET_VERSION_LAYOUT:-}" in
    *prev*) [ -n "${DEVNET_PREV_VERSION:-}" ] || previous_release || give_up "the previous release could not be fetched" ;;
  esac

  # devnet.sh prints the token of the network, so its output goes to a file.
  timeout --kill-after=60 1800 ./scripts/devnet.sh start 6 > "$NETWORK_WORK/devnet-start.log" 2>&1 \
    || { tail -40 "$NETWORK_WORK/devnet-start.log" | masked; give_up "the network did not start"; }
  token=$(grep -v '^#' .devnet/node1/auth.token | head -1)
  [ -n "$token" ] || give_up "the network has no token"
  echo "::add-mask::$token"
  node scripts/devnet-network-job.mjs stores || give_up "nodes 3 and 4 do not use Blazegraph"
}

# suites NAME SECONDS [ID...]: all comprehensive suites, or only the named ones. SIGTERM lets a suite clean up first.
suites() {
  local name=$1 seconds=$2; shift 2
  echo "::group::$name"
  RESULTS_DIR="$NETWORK_WORK/results/$name" ONLY_SUITES="$*" DEVNET_CANCEL_GRACE_SECONDS=120 \
    timeout --kill-after=180 "$seconds" ./scripts/devnet-comprehensive.sh 2>&1 | masked
  local status=${PIPESTATUS[0]}
  echo "::endgroup::"
  return "$status"
}

# alone SECONDS ID: one suite without a devnet, with the same kind of report.
alone() {
  local seconds=$1 id=$2 results="$NETWORK_WORK/results/suites" command record not_run began=$SECONDS status=0 result=PASS
  mkdir -p "$results"
  command=$(ONLY_SUITES="$id" node scripts/lib/qa/devnet-suites.mjs list | cut -f 4)
  [ -n "$command" ] || { echo "::error::$id has no command"; return 1; }
  echo "::group::$id"
  timeout --kill-after=60 "$seconds" bash -c "$command" > "$results/$id.log" 2>&1 || status=$?
  # What the harness recorded, maybe in the folder of another one that it starts. `save` masks and keeps .jsonl files.
  for record in devnet/*/artifacts/*.json; do [ ! -f "$record" ] || cp "$record" "$results/$(basename "$record")l"; done
  tail -200 "$results/$id.log" | masked
  echo "::endgroup::"
  case $status in 0) ;; 124|137) result=CANCELLED ;; *) result="FAIL:$status" ;; esac
  not_run=$(grep -w 'NOT RUN' "$results/$id.log" | sort -u | wc -l)
  printf '{"suites":[{"id":"%s","result":"%s","elapsedSeconds":%d,"notRun":%d}]}\n' \
    "$id" "$result" $((SECONDS - began)) "$not_run" > "$results/REPORT.json"
  return "$status"
}

run() {
  local name ids limit began status=0
  name=$(node -p 'JSON.parse(process.env.JOB).name')
  ids=$(node -p 'JSON.parse(process.env.JOB).suites.join(" ")')
  limit=$(node -p 'JSON.parse(process.env.JOB).limit * 60')
  if [ "$NETWORK" = none ]; then alone "$limit" "$ids"; return; fi
  if [ "$name" != all-in-a-row ]; then suites suites "$limit" $ids; return; fi
  # What a local run does, then the extras on the same, used network. The upgrade suite replaces the network, so it comes last.
  began=$SECONDS
  SKIP_UPGRADE=1 suites comprehensive "$limit" || status=1
  time_left() { [ $((limit - SECONDS + began)) -gt 60 ] || { echo "::error::no time left for the other suites"; return 1; }; }
  time_left || return 1
  suites extras $((limit - SECONDS + began)) $(node scripts/lib/qa/devnet-suites.mjs extras-in-a-row) || status=1
  time_left || return 1
  node scripts/devnet-network-job.mjs save-devnet devnet-before-upgrade || status=1
  suites upgrade $((limit - SECONDS + began)) upgrade-from-previous-release || status=1
  return "$status"
}

case "${1:-}" in
  start) start ;;
  run) status=0; run || status=$?
    for c in $(docker ps -a --format '{{.Names}}' | grep -i blazegraph); do
      docker logs "$c" > /tmp/names/log.txt 2>&1
      echo "NAMES $c: $(grep -a 'TRACE so far' /tmp/names/log.txt | tail -1)"; echo "NAMES $c: $(grep -ac 'TRACE two-objects' /tmp/names/log.txt) names with two objects"
      grep -a 'TRACE two-objects' /tmp/names/log.txt | head -40 | sed 's/^/NAMES /'
    done
    exit $status ;;
  *) echo "usage: $0 start|run" >&2; exit 2 ;;
esac
