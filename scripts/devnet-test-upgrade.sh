#!/usr/bin/env bash
#
# In-place upgrade of a devnet: previous release -> the build under test.
#
# Every other devnet suite starts all six nodes on one build with empty data.
# This one does what a release does to a running network:
#
#   1. start the six-node devnet on the PREVIOUS RELEASE
#      (DEVNET_VERSION_LAYOUT="all:<ref>", see scripts/devnet.sh), and a seventh
#      node on the default store, which the six don't use;
#   2. write through that release, on every store backend;
#   3. restart every node on the build under test with
#      `devnet.sh restart-node N`, one node at a time, on the same data, and
#      watch every answer of that node: right rows or a retryable 503;
#   4. require that every node starts, reports the new version and build, still
#      serves what was written, and can publish and receive again.
#
# IT OWNS THE DEVNET. A devnet that is running is stopped and replaced (its
# node logs are copied to the results directory first). The devnet is left
# running on the build under test when the script ends, without the seventh node.
# In devnet/suites.json this is therefore the last comprehensive suite.
#
# What is written (nodes 1-2 managed Oxigraph, 3-4 Blazegraph, 5-6 an external
# SPARQL endpoint, 7 the embedded default store; 1-4 are Cores, 5-7 are Edges).
# Each backend has one node that writes and one that receives, or both in one,
# and a writer's member is on another backend:
#
#     writer 1 (managed Oxigraph)   -> member 6 (external endpoint)
#     writer 3 (Blazegraph)         -> member 2 (managed Oxigraph)
#     writer 5 (external endpoint)  -> member 7 (embedded store)
#     writer 7 (embedded store)     -> member 4 (Blazegraph)
#
#   Per writer, a PUBLIC and a PRIVATE context graph, both created and
#   registered on the previous release. The member subscribes to the public
#   one and joins the private one through the signed join request. In each:
#     - a shared-memory asset                    (member reads it in shared memory)
#     - a published asset, then an UPDATE of it  (member reads the updated
#                                                 version, and only that one, in
#                                                 verified memory)
#     - a QUEUED (asynchronous) publication      (the job finalizes; member reads
#                                                 it in verified memory)
#     - a working-memory draft that is not shared before the upgrade
#   Plus one published asset from EVERY node in the registered public graph the
#   devnet starts with (DEVNET_CONTEXT_GRAPH, default devnet-test), which every
#   node must read.
#
# After the upgrade, without writing anything first:
#     every node reports the version and commit of the build under test and
#     its backend;
#     every read above still answers the same; every draft is still there;
#     every member still lists both subscriptions; every writer still holds its
#     queued publications as finalized.
# Then, on the upgraded network:
#     each writer shares a new asset, publishes a new asset, queues a
#     publication, updates the asset it published before the upgrade (once more:
#     that one had been updated before) and its asset in the common graph (for
#     the first time), and shares the draft it wrote before the upgrade; its
#     member must read all of them, and every node the common ones.
#     Every node publishes once more into the common graph and every node must
#     read all seven.
#
# Old values. After an update on the build under test the new value is the only
# one, for the writer as for everybody else, whichever release wrote the old one.
# Releases up to 10.2.5 left the writer a second copy of the first version of an
# asset it updated (issue 4425), and an upgrade does not touch it until the next
# update. So on data of such a release, and only until that update, the writer may
# read "asset version 1" beside the current version. Each such read is printed
# (`also read [...] tolerated`) and counted in the summary.
#
# Every node runs the SHIPPED chain-request budget here, not the local one the
# other suites run with: scripts/devnet.sh gives the local budget only to a
# node it starts on the build under test, and a restart keeps the node's
# configuration, as an operator's upgrade does. The control run is started the
# same way, so that it differs from an upgrade in the build alone.
#
# Exit codes (the convention of devnet-test-store-outage.sh):
#   0 = the upgrade was exercised and every check held.
#   3 = the upgrade was NOT exercised: the previous release could not be
#       resolved, built, started, written through, or did not reach the
#       expected state itself (one or two lost shares aside, see
#       DEVNET_UPGRADE_BASELINE_WAIT_S). Nothing here says anything about the build
#       under test, and it is never a pass.
#   other non-zero = a check failed on or after the first upgraded node.
#
# Env:
#   DEVNET_UPGRADE_FROM       the ref the devnet starts on. Default: the newest
#                             release tag that is not above the workspace version
#                             and is not the commit under test (fetched when this
#                             checkout has no tags; DEVNET_PREV_VERSION overrides
#                             it, as for DEVNET_VERSION_LAYOUT). A tag, or
#                             `current`: no upgrade, the same build restarted on
#                             its data (a control for this scenario itself).
#   DEVNET_UPGRADE_CONTROL_SKIPS  1 = a good `current` run ends as skipped (3), so
#                             that the complete run doesn't count it as an upgrade.
#   DEVNET_UPGRADE_RESULTS    where logs and read results go
#                             (default $DEVNET_DIR/upgrade-results/<utc time>).
#   DEVNET_UPGRADE_BASELINE_WAIT_S  seconds the previous release has to reach the
#                             written state (default 300).
#                             One or two shares that the previous release itself
#                             never brought to a node are set aside and named, and
#                             the upgrade is tested with everything else.
#   DEVNET_UPGRADE_SERVE_WAIT_S     seconds an upgraded network has to serve
#                             again what it held (default 240).
#   DEVNET_UPGRADE_RECEIVE_WAIT_S   seconds new writes have to arrive after the
#                             upgrade (default 300).
#   DEVNET_UPGRADE_UPDATE_WAIT_S    seconds an update is asked again while Cores
#                             decline it as temporarily unavailable (default 300:
#                             a Core acknowledges an update only once it has
#                             promoted the version being replaced).
#   DEVNET_UPGRADE_MESH_WAIT_S      seconds the restarted nodes have to connect to
#                             each other before the checks begin (default 90;
#                             reported, never a failure by itself).
#   DEVNET_DIR, API_PORT_BASE, HARDHAT_PORT, DEVNET_CONTEXT_GRAPH and the store
#   ports of scripts/devnet.sh are honoured.
#
# The first run on a ref builds it once under .devnet-versions/<ref> (several
# minutes); later runs reuse that build. Contracts are deployed from the build
# under test, as for every version layout.
#
# Run:  ./scripts/devnet-test-upgrade.sh
#       DEVNET_UPGRADE_FROM=v10.2.3 ./scripts/devnet-test-upgrade.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export REPO_ROOT
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
export DEVNET_DIR
API_PORT_BASE="${API_PORT_BASE:-9201}"
HARDHAT_PORT="${HARDHAT_PORT:-8545}"
DEFAULT_STORE_NODE=7
NUM_NODES=7
COMMON_GRAPH="${DEVNET_CONTEXT_GRAPH:-devnet-test}"
BASELINE_WAIT_S="${DEVNET_UPGRADE_BASELINE_WAIT_S:-300}"
SERVE_WAIT_S="${DEVNET_UPGRADE_SERVE_WAIT_S:-240}"
RECEIVE_WAIT_S="${DEVNET_UPGRADE_RECEIVE_WAIT_S:-300}"
MESH_WAIT_S="${DEVNET_UPGRADE_MESH_WAIT_S:-90}"
UPDATE_WAIT_S="${DEVNET_UPGRADE_UPDATE_WAIT_S:-300}"
DKG_API_MAXTIME="${DKG_API_MAXTIME:-180}"
# The update-seal helpers read the chain through RPC_URL.
export RPC_URL="${RPC_URL:-http://127.0.0.1:$HARDHAT_PORT}"
SKIP_EXIT=3
SCHEMA_NAME="http://schema.org/name"
STAMP="$(date +%s)"
RESULTS="${DEVNET_UPGRADE_RESULTS:-$DEVNET_DIR/upgrade-results/$(date -u +'%Y%m%dT%H%M%SZ')}"

WRITERS=(1 3 5 7)
member_of() { case "$1" in 1) echo 6 ;; 3) echo 2 ;; 5) echo 7 ;; 7) echo 4 ;; esac; }
expected_backend() { case "$1" in 1|2) echo oxigraph-server ;; 3|4) echo blazegraph ;; 5|6) echo sparql-http ;; 7) echo oxigraph-worker ;; esac; }
backend_label() { case "$1" in 1|2) echo "managed Oxigraph" ;; 3|4) echo "Blazegraph" ;; 5|6) echo "external SPARQL endpoint" ;; 7) echo "embedded store" ;; esac; }

PASS=0; FAIL=0
PHASE="previous release"
say()  { echo "[upgrade] $*"; }
BEGAN=$(date +%s)
step() { echo; echo "[upgrade] === $* === (+$(( $(date +%s) - BEGAN ))s)"; }
ok()   { PASS=$((PASS + 1)); echo "[upgrade]   ok: $*"; }
bad()  { FAIL=$((FAIL + 1)); echo "[upgrade]   FAIL: $*" >&2; }
skip() { echo "[upgrade] SKIP: $*"; echo "[upgrade] The upgrade was not exercised (exit $SKIP_EXIT)."; exit "$SKIP_EXIT"; }
# Before the first node is upgraded a problem is the previous release's or the
# harness's, so the upgrade was not exercised; afterwards it is a failed check.
stop_here() {
  if [ "$PHASE" = "previous release" ]; then skip "$*"; fi
  echo "[upgrade] FAIL: $*" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || skip "curl not available"
command -v node >/dev/null 2>&1 || skip "node not available"
command -v git >/dev/null 2>&1 || skip "git not available"

# shellcheck source=devnet-lib.sh
. "$SCRIPT_DIR/devnet-lib.sh" || skip "cannot source scripts/devnet-lib.sh"
# The curated-join and update-seal helpers call api_call (body on stdout).
api_call() { body_of "$(api "$@")"; }
# shellcheck source=devnet-publish-helpers.sh
. "$SCRIPT_DIR/devnet-publish-helpers.sh" || skip "cannot source scripts/devnet-publish-helpers.sh"
# shellcheck source=devnet-curated-join-helpers.sh
. "$SCRIPT_DIR/devnet-curated-join-helpers.sh" || skip "cannot source scripts/devnet-curated-join-helpers.sh"
# shellcheck source=devnet-update-helpers.sh
. "$SCRIPT_DIR/devnet-update-helpers.sh" || skip "cannot source scripts/devnet-update-helpers.sh"
# shellcheck source=devnet-upgrade-helpers.sh
. "$SCRIPT_DIR/devnet-upgrade-helpers.sh" || skip "cannot source scripts/devnet-upgrade-helpers.sh"

DEVNET_SH="$SCRIPT_DIR/devnet.sh"

# ---------------------------------------------------------------------------
# 0. Which builds
# ---------------------------------------------------------------------------
# The identity a node of the build under test reports: stamped at compile time
# when the build has a stamp, else the checkout's commit (scripts/devnet.sh and
# the status route follow the same order).
NEW_COMMIT="$(BUILD_INFO="$REPO_ROOT/packages/cli/build-info.json" node -e '
  try { process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.env.BUILD_INFO, "utf8")).commit ?? "")); }
  catch { process.stdout.write(""); }')"
case "$NEW_COMMIT" in ''|unknown|uncommitted) NEW_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)" ;; esac
[ -n "$NEW_COMMIT" ] || skip "cannot tell which commit the build under test is (no packages/cli/build-info.json and no git checkout)"
[ -f "$REPO_ROOT/packages/cli/dist/cli.js" ] || skip "the build under test is not built (packages/cli/dist/cli.js is missing); run pnpm build first"
# The version a node of the build under test reports: the CLI package's.
NEW_VERSION="$(PACKAGE="$REPO_ROOT/packages/cli/package.json" node -e '
  try { process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.env.PACKAGE, "utf8")).version ?? "")); }
  catch { process.stdout.write(""); }')"
[ -n "$NEW_VERSION" ] || skip "cannot read the version of the build under test from packages/cli/package.json"

# A shallow checkout has no tags. The fetch keeps it shallow and a full one full.
SHALLOW=()
[ "$(git -C "$REPO_ROOT" rev-parse --is-shallow-repository 2>/dev/null)" != true ] || SHALLOW=(--depth 1)
have_tag() {
  git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/tags/$1^{commit}" >/dev/null 2>&1 \
    || git -C "$REPO_ROOT" fetch --quiet --no-tags ${SHALLOW[@]+"${SHALLOW[@]}"} origin "refs/tags/$1:refs/tags/$1" 2>/dev/null
}
# Release tags that are not above the workspace version, newest first. Origin is
# asked too: a checkout may lack the newest release.
release_tags() {
  { git -C "$REPO_ROOT" tag; git -C "$REPO_ROOT" ls-remote --tags --refs origin 2>/dev/null | sed 's|.*refs/tags/||'; } \
    | VERSION="$NEW_VERSION" node -e '
      const parts = (text) => text.replace(/^v/, "").split("-")[0].split(".").map(Number);
      const compare = (a, b) => { const [x, y] = [parts(a), parts(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
      const tags = new Set(require("fs").readFileSync(0, "utf8").split("\n").filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag)));
      console.log([...tags].filter((tag) => compare(tag, process.env.VERSION) <= 0).sort((a, b) => compare(b, a)).join("\n"));'
}
FROM_REF="${DEVNET_UPGRADE_FROM:-${DEVNET_PREV_VERSION:-}}"
if [ -z "$FROM_REF" ]; then
  for tag in $(release_tags); do
    have_tag "$tag" || continue
    [ "$(git -C "$REPO_ROOT" rev-parse "refs/tags/$tag^{commit}")" != "$NEW_COMMIT" ] || continue
    FROM_REF="$tag"; break
  done
  [ -n "$FROM_REF" ] || skip "no release tag up to the workspace version $NEW_VERSION was found, here or at origin; set DEVNET_UPGRADE_FROM to the ref to upgrade from"
fi

if [ "$FROM_REF" = "current" ]; then
  CONTROL=1
  FROM_COMMIT="$NEW_COMMIT"
  FROM_LAYOUT="all:current"
else
  CONTROL=0
  case "$FROM_REF" in v[0-9]*) have_tag "$FROM_REF" || true ;; esac
  FROM_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${FROM_REF}^{commit}" 2>/dev/null || true)"
  [ -n "$FROM_COMMIT" ] || skip "ref '$FROM_REF' does not resolve to a commit in this checkout (fetch the release tags, or set DEVNET_UPGRADE_FROM)"
  FROM_LAYOUT="all:$FROM_REF"
  case "$NEW_COMMIT" in
    "$FROM_COMMIT"*) skip "'$FROM_REF' is the commit of the build under test (${FROM_COMMIT:0:9}): there is nothing to upgrade. Set DEVNET_UPGRADE_FROM to an older release, or to 'current' for the restart control" ;;
  esac
fi

# The leftover copy described in the header: the version that may still be read
# beside the current one before the next update, "" when none may.
PUBLISHED_VERSION="asset version 1"
LEFTOVER=""
if [ "$CONTROL" = "0" ]; then
  FROM_VERSION="$(git -C "$REPO_ROOT" show "$FROM_COMMIT:packages/cli/package.json" 2>/dev/null | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
  [ "$(printf '%s\n10.2.5\n' "${FROM_VERSION:-99}" | sort -V | tail -1)" != "10.2.5" ] || LEFTOVER="$PUBLISHED_VERSION"
fi

mkdir -p "$RESULTS" || skip "cannot create the results directory $RESULTS"
say "results: $RESULTS"
if [ "$CONTROL" = "1" ]; then
  say "CONTROL RUN (DEVNET_UPGRADE_FROM=current): the build under test (${NEW_COMMIT:0:9}) is restarted on its own data; no upgrade is exercised"
else
  say "upgrade from $FROM_REF (${FROM_COMMIT:0:9}) to the build under test (v$NEW_VERSION ${NEW_COMMIT:0:9})"
fi

# Two of the store backends need Docker. Find out before the
# running devnet is touched.
command -v docker >/dev/null 2>&1 || skip "docker not available: the Blazegraph and external-endpoint nodes cannot be provisioned"
( docker info >/dev/null 2>&1 ) & docker_probe=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$docker_probe" 2>/dev/null || break; sleep 1; done
if kill -0 "$docker_probe" 2>/dev/null; then
  kill -9 "$docker_probe" 2>/dev/null; wait "$docker_probe" 2>/dev/null
  skip "docker did not answer within 10s: the Blazegraph and external-endpoint nodes cannot be provisioned"
fi
wait "$docker_probe" 2>/dev/null || skip "docker is not running: the Blazegraph and external-endpoint nodes cannot be provisioned"

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
status_field() { # <node> <field> -> value ("" when the node does not answer 200)
  local response
  response="$(api "$1" GET /api/status)"
  [ "$(code_of "$response")" = "200" ] || { printf ''; return 1; }
  field "$(body_of "$response")" "$2"
}

wait_node_up() { # <node> <seconds>
  local i
  for i in $(seq 1 "$2"); do
    node_up "$1" && return 0
    sleep 1
  done
  return 1
}

# Every node must report the expected commit and its backend, and the expected
# version when one is given.
# <label> <expected commit> [expected version] -> 0 when all do; prints one line per node.
report_builds() {
  local label="$1" expected="$2" expected_version="${3:-}" n version commit backend role wrong=0
  for n in $(seq 1 "$NUM_NODES"); do
    version="$(status_field "$n" version)"; commit="$(status_field "$n" commit)"
    backend="$(status_field "$n" storeBackend)"; role="$(status_field "$n" nodeRole)"
    if [ -z "$commit" ]; then
      say "  node $n: no answer from /api/status"
      wrong=$((wrong + 1))
      continue
    fi
    say "  node $n ($role, $backend): v$version ${commit:0:9}${commit:40}"
    printf '%s\tnode%s\t%s\t%s\tv%s\t%s\n' "$label" "$n" "$role" "$backend" "$version" "$commit" >> "$RESULTS/builds.tsv"
    case "$commit" in "$expected"*) : ;; *) wrong=$((wrong + 1)); say "    expected commit ${expected:0:9}" ;; esac
    if [ -n "$expected_version" ] && [ "$version" != "$expected_version" ]; then
      wrong=$((wrong + 1)); say "    expected version $expected_version"
    fi
    [ "$backend" = "$(expected_backend "$n")" ] || { wrong=$((wrong + 1)); say "    expected store backend $(expected_backend "$n")"; }
  done
  [ "$wrong" -eq 0 ]
}

# The reads a node must answer, as tab-separated lines:
#   label <TAB> node <TAB> graph <TAB> view <TAB> subject <TAB> value <TAB> tolerated
# `tolerated` is empty, or the one value that may be read beside `value`.
EXPECT_BEFORE="$RESULTS/expected-before.tsv"   # written before the upgrade
EXPECT_AFTER="$RESULTS/expected-after.tsv"     # the state after the writes on the upgraded network
SET_ASIDE="$RESULTS/set-aside.tsv"             # shares the previous release itself did not bring to a node
: > "$EXPECT_BEFORE"; : > "$EXPECT_AFTER"; : > "$SET_ASIDE"
expect() { # <file> <label> <node> <graph> <view> <subject> <value> [tolerated]
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" "$7" "${8:-}" >> "$1"
}
# expect_updated <file> <writer> <member> <kind> <graph> <current version> [leftover the writer may still read]
expect_updated() {
  expect "$1" "writer node $2 reads the updated asset of node $2's $4 graph, and only that version (verified memory)" \
    "$2" "$5" "$VM" "$(subject "$2" "$4" asset)" "$6" "${7:-}"
  expect "$1" "member node $3 reads the updated asset of node $2's $4 graph, and only that version (verified memory)" \
    "$3" "$5" "$VM" "$(subject "$2" "$4" asset)" "$6"
}

# expected_json <tsv> <file>: the list as the command that reads the nodes takes it.
expected_json() {
  TSV="$1" node -e '
    const lines = require("fs").readFileSync(process.env.TSV, "utf8").split("\n").filter(Boolean);
    process.stdout.write(JSON.stringify(lines.map((line) => {
      const [label, node, contextGraphId, view, subject, value, tolerated] = line.split("\t");
      return { label, node: Number(node), contextGraphId, view, subject, values: [value], ...(tolerated ? { tolerated: [tolerated] } : {}) };
    })));' > "$2"
}
# check_state <name> <tsv> <seconds>: wait for every read of the list. 0 all met,
# 1 a valid read showed another state, 2 a read never became valid.
check_state() {
  local name="$1" tsv="$2" seconds="$3" status
  expected_json "$tsv" "$RESULTS/$name.expected.json" || return 2
  node "$SCRIPT_DIR/lib/qa/expected-state-cli.mjs" "$RESULTS/$name.expected.json" \
    --devnet-dir "$DEVNET_DIR" --api-port-base "$API_PORT_BASE" --timeout-s "$seconds" --interval-s 3 \
    --out "$RESULTS/$name.results.json" > "$RESULTS/$name.log" 2>&1
  status=$?
  sed 's/^/[upgrade]     /' "$RESULTS/$name.log"
  TOLERATED_LAST="$(grep -c '; also read ' "$RESULTS/$name.log" 2>/dev/null || true)"
  if [ "${TOLERATED_LAST:-0}" -gt 0 ]; then
    say "  note: $TOLERATED_LAST of these reads also returned the version an updated asset was published with, tolerated until its next update (see the header)"
    printf '%s\t%s\n' "$name" "$TOLERATED_LAST" >> "$RESULTS/tolerated-reads.tsv"
  fi
  return "$status"
}

VM="verifiable-memory"
SWM="shared-working-memory"
AGENT=(); COMMON_ID=(); PUBLIC=(); PRIVATE=(); ASSET_ID_PUBLIC=(); ASSET_ID_PRIVATE=(); JOB_PUBLIC=(); JOB_PRIVATE=()
subject() { echo "urn:dkg-upgrade:$STAMP:n$1:$2:$3"; }     # <node> <public|private|common> <what>
asset_name() { echo "upg-$STAMP-n$1-$2-$3"; }
graph_of() { if [ "$2" = "public" ]; then echo "${PUBLIC[$1]}"; else echo "${PRIVATE[$1]}"; fi; }

# ---------------------------------------------------------------------------
# 1. Replace the running devnet with one on the previous release
# ---------------------------------------------------------------------------
step "1. start the devnet on ${FROM_REF} (layout ${FROM_LAYOUT})"
if ls "$DEVNET_DIR"/node*/daemon.log >/dev/null 2>&1; then
  mkdir -p "$RESULTS/replaced-devnet"
  for log in "$DEVNET_DIR"/node*/daemon.log; do
    cp "$log" "$RESULTS/replaced-devnet/$(basename "$(dirname "$log")")-daemon.log" 2>/dev/null || true
  done
  say "kept the node logs of the devnet being replaced in $RESULTS/replaced-devnet"
fi
"$DEVNET_SH" stop > "$RESULTS/devnet-stop.log" 2>&1 || true
# The seventh node belongs to this script alone: other suites add their own.
remove_default_store_node() {
  [ -d "$DEVNET_DIR/node$DEFAULT_STORE_NODE" ] || return 0
  cp "$DEVNET_DIR/node$DEFAULT_STORE_NODE/daemon.log" "$RESULTS/node$DEFAULT_STORE_NODE-daemon.log" 2>/dev/null || true
  "$DEVNET_SH" stop-node "$DEFAULT_STORE_NODE" > /dev/null 2>&1 || true
  rm -rf "${DEVNET_DIR:?}/node$DEFAULT_STORE_NODE"
}
remove_default_store_node
trap remove_default_store_node EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
START_BEGAN=$(date +%s)
# DEVNET_ENABLE_PUBLISHER=1 is how the release process starts the devnet: it
# gives every node a publisher wallet, without which a node accepts no queued
# publication. DEVNET_RPC_BUDGET=shipped: see the header.
if ! DEVNET_VERSION_LAYOUT="$FROM_LAYOUT" DEVNET_REQUIRE_ALL_BACKENDS=1 DEVNET_ENABLE_PUBLISHER=1 DEVNET_RPC_BUDGET=shipped \
  "$DEVNET_SH" start 6 > "$RESULTS/devnet-start.log" 2>&1; then
  tail -n 25 "$RESULTS/devnet-start.log" | sed 's/^/[upgrade]     /'
  skip "the devnet did not start on $FROM_REF (log: $RESULTS/devnet-start.log)"
fi
DEVNET_VERSION_LAYOUT="$FROM_LAYOUT" DEVNET_ENABLE_PUBLISHER=1 DEVNET_RPC_BUDGET=shipped \
  "$DEVNET_SH" addnode "$DEFAULT_STORE_NODE" edge > "$RESULTS/devnet-addnode.log" 2>&1 \
  || skip "node $DEFAULT_STORE_NODE did not start on $FROM_REF (log: $RESULTS/devnet-addnode.log)"
rejoin_node "$DEFAULT_STORE_NODE" || skip "node $DEFAULT_STORE_NODE did not get into the network on $FROM_REF"
api "$DEFAULT_STORE_NODE" POST /api/identity/ensure '{}' > /dev/null
say "devnet started in $(( $(date +%s) - START_BEGAN ))s"
report_builds before "$FROM_COMMIT" || skip "not every node runs $FROM_REF (${FROM_COMMIT:0:9}) on its expected store backend after the start"

for n in $(seq 1 "$NUM_NODES"); do
  AGENT[$n]="$(field "$(body_of "$(api "$n" GET /api/agent/identity)")" agentAddress)"
  [ -n "${AGENT[$n]}" ] || skip "node $n did not report its agent address"
done

# ---------------------------------------------------------------------------
# 2. Write through the previous release
# ---------------------------------------------------------------------------
step "2. write on ${FROM_REF}: every node publishes into the common public graph '$COMMON_GRAPH'"
for n in $(seq 1 "$NUM_NODES"); do
  share_asset "$n" "$COMMON_GRAPH" "$(asset_name "$n" common before)" "$(subject "$n" common before)" "common before the upgrade, from node $n" \
    || skip "node $n ($(backend_label "$n")) could not share into '$COMMON_GRAPH' on $FROM_REF: $LAST_ERROR"
  COMMON_ID[$n]="$(publish_asset "$n" "$COMMON_GRAPH" "$(asset_name "$n" common before)")" \
    || skip "node $n ($(backend_label "$n")) could not publish into '$COMMON_GRAPH' on $FROM_REF: $LAST_ERROR"
  say "  node $n published"
  for reader in $(seq 1 "$NUM_NODES"); do
    expect "$EXPECT_BEFORE" "node $reader reads node $n's asset in '$COMMON_GRAPH' (verified memory)" "$reader" "$COMMON_GRAPH" "$VM" \
      "$(subject "$n" common before)" "common before the upgrade, from node $n"
    # The writers update theirs after the upgrade.
    after="common before the upgrade, from node $n"
    case " ${WRITERS[*]} " in *" $n "*) after="common updated after the upgrade, from node $n" ;; esac
    expect "$EXPECT_AFTER" "node $reader reads node $n's older asset in '$COMMON_GRAPH', and only its current version (verified memory)" \
      "$reader" "$COMMON_GRAPH" "$VM" "$(subject "$n" common before)" "$after"
  done
done

for w in "${WRITERS[@]}"; do
  m="$(member_of "$w")"
  step "2. write on ${FROM_REF}: writer node $w ($(backend_label "$w")), member node $m ($(backend_label "$m"))"
  PUBLIC[$w]="${AGENT[$w]}/upgrade-$STAMP-public"
  PRIVATE[$w]="${AGENT[$w]}/upgrade-$STAMP-private"

  create_graph "$w" "${PUBLIC[$w]}" "upgrade $STAMP public (node $w)" 0 1 \
    || skip "node $w could not create and register its public graph on $FROM_REF: $LAST_ERROR"
  subscribe "$m" "${PUBLIC[$w]}" \
    || skip "member node $m could not subscribe to node $w's public graph on $FROM_REF: $LAST_ERROR"
  create_graph "$w" "${PRIVATE[$w]}" "upgrade $STAMP private (node $w)" 1 0 "[\"${AGENT[$w]}\",\"${AGENT[$m]}\"]" \
    || skip "node $w could not create and register its private graph on $FROM_REF: $LAST_ERROR"
  devnet_join_curated_member "$m" "$w" "${PRIVATE[$w]}" "${AGENT[$m]}" \
    || skip "member node $m could not join node $w's private graph on $FROM_REF (signed join request, approval, subscription)"
  say "  graphs created; member subscribed to the public graph and joined the private one"

  for kind in public private; do
    g="$(graph_of "$w" "$kind")"
    share_asset "$w" "$g" "$(asset_name "$w" "$kind" shared)" "$(subject "$w" "$kind" shared)" "shared before the upgrade" \
      || skip "node $w could not share into its $kind graph on $FROM_REF: $LAST_ERROR"
    share_asset "$w" "$g" "$(asset_name "$w" "$kind" asset)" "$(subject "$w" "$kind" asset)" "$PUBLISHED_VERSION" \
      || skip "node $w could not share the asset it is about to publish ($kind graph) on $FROM_REF: $LAST_ERROR"
    asset_id="$(publish_asset "$w" "$g" "$(asset_name "$w" "$kind" asset)")" \
      || skip "node $w could not publish into its $kind graph on $FROM_REF: $LAST_ERROR"
    update_asset "$w" "$g" "$asset_id" "$(subject "$w" "$kind" asset)" "asset version 2, updated before the upgrade" \
      || skip "node $w could not update its published asset ($kind graph) on $FROM_REF: $LAST_ERROR"
    draft_asset "$w" "$g" "$(asset_name "$w" "$kind" draft)" "$(subject "$w" "$kind" draft)" "draft written before the upgrade" \
      || skip "node $w could not write a working-memory draft ($kind graph) on $FROM_REF: $LAST_ERROR"
    share_asset "$w" "$g" "$(asset_name "$w" "$kind" queued)" "$(subject "$w" "$kind" queued)" "queued before the upgrade" \
      || skip "node $w could not share the asset it is about to queue ($kind graph) on $FROM_REF: $LAST_ERROR"
    job_id="$(queue_publication "$w" "$g" "$(asset_name "$w" "$kind" queued)")" \
      || skip "node $w did not accept a queued publication ($kind graph) on $FROM_REF: $LAST_ERROR"
    wait_job_finalized "$w" "$job_id" 180 \
      || skip "node $w did not finalize its queued publication ($kind graph) on $FROM_REF: $LAST_ERROR"
    if [ "$kind" = "public" ]; then ASSET_ID_PUBLIC[$w]="$asset_id"; JOB_PUBLIC[$w]="$job_id"; else ASSET_ID_PRIVATE[$w]="$asset_id"; JOB_PRIVATE[$w]="$job_id"; fi
    say "  $kind graph: shared, published (asset $asset_id), updated, draft written, queued publication finalized (job $job_id)"
    for reader in "$w" "$m"; do
      if [ "$reader" = "$w" ]; then who="writer node $w"; else who="member node $m"; fi
      expect "$EXPECT_BEFORE" "$who reads the shared asset of node $w's $kind graph (shared memory)" "$reader" "$g" "$SWM" \
        "$(subject "$w" "$kind" shared)" "shared before the upgrade"
      expect "$EXPECT_AFTER" "$who reads the shared asset of node $w's $kind graph (shared memory)" "$reader" "$g" "$SWM" \
        "$(subject "$w" "$kind" shared)" "shared before the upgrade"
      for file in "$EXPECT_BEFORE" "$EXPECT_AFTER"; do
        expect "$file" "$who reads the queued publication of node $w's $kind graph (verified memory)" "$reader" "$g" "$VM" \
          "$(subject "$w" "$kind" queued)" "queued before the upgrade"
      done
    done
    expect_updated "$EXPECT_BEFORE" "$w" "$m" "$kind" "$g" "asset version 2, updated before the upgrade" "$LEFTOVER"
  done
done

step "2. the previous release reaches the written state (up to ${BASELINE_WAIT_S}s)"
if ! check_state before-upgrade "$EXPECT_BEFORE" "$BASELINE_WAIT_S"; then
  # That the previous release lost a share says nothing about the build under test, and the other reads are worth the upgrade.
  node "$SCRIPT_DIR/lib/qa/expected-state-cli.mjs" "$RESULTS/before-upgrade.results.json" --undelivered-shares 2 > "$RESULTS/set-aside.labels" \
    || skip "$FROM_REF did not reach the state written through it (reads above; results: $RESULTS/before-upgrade.results.json)"
  awk -F'\t' 'NR == FNR { aside[$0]; next } $1 in aside' "$RESULTS/set-aside.labels" "$EXPECT_BEFORE" > "$SET_ASIDE"
  for file in "$EXPECT_BEFORE" "$EXPECT_AFTER"; do
    awk -F'\t' 'NR == FNR { aside[$0]; next } !($1 in aside)' "$RESULTS/set-aside.labels" "$file" > "$file.kept" && mv "$file.kept" "$file"
  done
  expected_json "$EXPECT_BEFORE" "$RESULTS/before-upgrade.expected.json" || skip "the list of reads could not be written again"
  say "  set aside, because $FROM_REF itself did not bring it: $(paste -sd ';' "$RESULTS/set-aside.labels")"
fi
for w in "${WRITERS[@]}"; do
  m="$(member_of "$w")"
  for kind in public private; do
    g="$(graph_of "$w" "$kind")"
    draft_holds "$w" "$g" "$(asset_name "$w" "$kind" draft)" "draft written before the upgrade" \
      || skip "node $w does not read back its $kind draft on $FROM_REF: $LAST_ERROR"
    subscribed "$m" "$g" || skip "member node $m does not list its subscription to node $w's $kind graph on $FROM_REF: $LAST_ERROR"
  done
done
say "baseline holds: $(wc -l < "$EXPECT_BEFORE" | tr -d ' ') reads, and $((2 * ${#WRITERS[@]})) drafts, subscriptions and queued publications each"

# ---------------------------------------------------------------------------
# 3. Upgrade: restart every node on the build under test, on the same data
# ---------------------------------------------------------------------------
step "3. restart every node on the build under test (${NEW_COMMIT:0:9}), one at a time"
PHASE="upgrade"
for n in $(seq 1 "$NUM_NODES"); do
  began=$(date +%s)
  # Reads the node all the time from before its stop until it has answered everything.
  node "$SCRIPT_DIR/lib/qa/expected-state-cli.mjs" "$RESULTS/before-upgrade.expected.json" --through-restart "$n" \
    --devnet-dir "$DEVNET_DIR" --api-port-base "$API_PORT_BASE" --timeout-s "$SERVE_WAIT_S" --interval-s 0.5 \
    --out "$RESULTS/restart-node$n.reads.json" > "$RESULTS/restart-node$n.reads.log" 2>&1 & watcher=$!
  sleep 2
  DEVNET_VERSION_LAYOUT="all:current" "$DEVNET_SH" restart-node "$n" > "$RESULTS/restart-node$n.log" 2>&1 \
    || say "  devnet.sh restart-node $n returned non-zero (log: $RESULTS/restart-node$n.log)"
  if ! wait_node_up "$n" 120; then
    kill "$watcher" 2>/dev/null
    tail -n 30 "$DEVNET_DIR/node$n/daemon.log" 2>/dev/null | sed 's/^/[upgrade]     /'
    stop_here "node $n ($(backend_label "$n")) did not start on the build under test with the data written by $FROM_REF (logs: $DEVNET_DIR/node$n/daemon.log, $DEVNET_DIR/node$n/console.log)"
  fi
  commit="$(status_field "$n" commit)"
  case "$commit" in
    "$NEW_COMMIT"*) ok "node $n ($(backend_label "$n")) answers on ${commit:0:9}${commit:40} after $(( $(date +%s) - began ))s" ;;
    *) kill "$watcher" 2>/dev/null
       stop_here "node $n answers on '${commit:0:9}' after its restart, not on the build under test (${NEW_COMMIT:0:9})" ;;
  esac
  if wait "$watcher"; then
    ok "node $n: $(head -1 "$RESULTS/restart-node$n.reads.log")"
  else
    sed 's/^/[upgrade]     /' "$RESULTS/restart-node$n.reads.log"
    bad "node $n ($(backend_label "$n")) answered something else than its rows or a retryable 503 after its restart, or not everything within ${SERVE_WAIT_S}s"
  fi
done
report_builds after "$NEW_COMMIT" "$NEW_VERSION" \
  || stop_here "not every node reports the build under test (v$NEW_VERSION ${NEW_COMMIT:0:9}) on its store backend after the upgrade"

# Every node has restarted and dialled its bootstrap peers as it came up. Give
# the mesh a bounded time to complete and print what each node holds. It is
# reported, not judged: a publication that cannot reach its Cores fails below
# with the node's own message, and this line then says why.
# Complete means: a Core holds every other node and an Edge holds every Core.
CORES=0; ROLE=()
for n in $(seq 1 "$NUM_NODES"); do
  ROLE[$n]="$(status_field "$n" nodeRole)"
  [ "${ROLE[$n]}" = "core" ] && CORES=$((CORES + 1))
done
mesh_began=$(date +%s)
while :; do
  short=""
  for n in $(seq 1 "$NUM_NODES"); do
    if [ "${ROLE[$n]}" = "core" ]; then need=$((NUM_NODES - 1)); else need="$CORES"; fi
    peers="$(status_field "$n" connectedPeers)"
    [ "${peers:-0}" -ge "$need" ] 2>/dev/null || short="$short node$n=${peers:-none}/$need"
  done
  [ -z "$short" ] && break
  [ $(( $(date +%s) - mesh_began )) -ge "$MESH_WAIT_S" ] && break
  sleep 3
done
if [ -z "$short" ]; then
  say "every Core is connected to the other $((NUM_NODES - 1)) nodes and every Edge to the $CORES Cores, after $(( $(date +%s) - mesh_began ))s"
else
  say "note: after ${MESH_WAIT_S}s the mesh is not complete (peers held of peers expected:$short)"
fi

# ---------------------------------------------------------------------------
# 4. The upgraded network still serves what was written
# ---------------------------------------------------------------------------
step "4. every node still serves what it held (up to ${SERVE_WAIT_S}s, nothing written yet)"
if check_state still-serves "$EXPECT_BEFORE" "$SERVE_WAIT_S"; then
  ok "all $(wc -l < "$EXPECT_BEFORE" | tr -d ' ') reads answer as before the upgrade"
else
  bad "$(grep -c -v '^ok ' "$RESULTS/still-serves.log") of $(wc -l < "$EXPECT_BEFORE" | tr -d ' ') reads do not answer as before the upgrade (results: $RESULTS/still-serves.results.json)"
fi
for w in "${WRITERS[@]}"; do
  m="$(member_of "$w")"
  for kind in public private; do
    g="$(graph_of "$w" "$kind")"
    if draft_holds "$w" "$g" "$(asset_name "$w" "$kind" draft)" "draft written before the upgrade"; then
      ok "node $w still holds the draft of its $kind graph"
    else
      bad "node $w lost the working-memory draft of its $kind graph: $LAST_ERROR"
    fi
    if subscribed "$m" "$g"; then
      ok "member node $m still lists its subscription to node $w's $kind graph"
    else
      bad "member node $m no longer lists its subscription to node $w's $kind graph: $LAST_ERROR"
    fi
    if [ "$kind" = "public" ]; then job_id="${JOB_PUBLIC[$w]}"; else job_id="${JOB_PRIVATE[$w]}"; fi
    status="$(job_status "$w" "$job_id")"
    if [ "$status" = "finalized" ]; then
      ok "node $w still holds its queued publication of the $kind graph as finalized (job $job_id)"
    else
      bad "node $w reports its finalized queued publication of the $kind graph as '${status:-unknown}' after the upgrade (job $job_id): $LAST_ERROR"
    fi
  done
done

# ---------------------------------------------------------------------------
# 5. The upgraded network can publish and receive again
# ---------------------------------------------------------------------------
step "5. write on the upgraded network"
for n in $(seq 1 "$NUM_NODES"); do
  if share_asset "$n" "$COMMON_GRAPH" "$(asset_name "$n" common after)" "$(subject "$n" common after)" "common after the upgrade, from node $n" \
    && publish_asset "$n" "$COMMON_GRAPH" "$(asset_name "$n" common after)" >/dev/null; then
    ok "node $n ($(backend_label "$n")) published into '$COMMON_GRAPH'"
  else
    bad "node $n ($(backend_label "$n")) could not publish into '$COMMON_GRAPH' after the upgrade: $LAST_ERROR"
  fi
  for reader in $(seq 1 "$NUM_NODES"); do
    expect "$EXPECT_AFTER" "node $reader reads node $n's new asset in '$COMMON_GRAPH' (verified memory)" "$reader" "$COMMON_GRAPH" "$VM" \
      "$(subject "$n" common after)" "common after the upgrade, from node $n"
  done
done

for w in "${WRITERS[@]}"; do
  m="$(member_of "$w")"
  if update_asset "$w" "$COMMON_GRAPH" "${COMMON_ID[$w]}" "$(subject "$w" common before)" "common updated after the upgrade, from node $w"; then
    ok "node $w updated its asset in '$COMMON_GRAPH' for the first time (asset ${COMMON_ID[$w]})"
  else
    bad "node $w could not update the asset it published before the upgrade in '$COMMON_GRAPH' (asset ${COMMON_ID[$w]}): $LAST_ERROR"
  fi
  for kind in public private; do
    g="$(graph_of "$w" "$kind")"
    if [ "$kind" = "public" ]; then asset_id="${ASSET_ID_PUBLIC[$w]}"; else asset_id="${ASSET_ID_PRIVATE[$w]}"; fi
    if share_asset "$w" "$g" "$(asset_name "$w" "$kind" shared-after)" "$(subject "$w" "$kind" shared-after)" "shared after the upgrade"; then
      ok "node $w shared a new asset into its $kind graph"
    else
      bad "node $w could not share into its $kind graph after the upgrade: $LAST_ERROR"
    fi
    if share_asset "$w" "$g" "$(asset_name "$w" "$kind" asset-after)" "$(subject "$w" "$kind" asset-after)" "asset published after the upgrade" \
      && publish_asset "$w" "$g" "$(asset_name "$w" "$kind" asset-after)" >/dev/null; then
      ok "node $w published a new asset into its $kind graph"
    else
      bad "node $w could not publish into its $kind graph after the upgrade: $LAST_ERROR"
    fi
    if update_asset "$w" "$g" "$asset_id" "$(subject "$w" "$kind" asset)" "asset version 3, updated after the upgrade"; then
      ok "node $w updated the asset it published before the upgrade ($kind graph, asset $asset_id)"
    else
      bad "node $w could not update the asset it published before the upgrade ($kind graph, asset $asset_id): $LAST_ERROR"
    fi
    if share_asset "$w" "$g" "$(asset_name "$w" "$kind" queued-after)" "$(subject "$w" "$kind" queued-after)" "queued after the upgrade" \
      && job_id="$(queue_publication "$w" "$g" "$(asset_name "$w" "$kind" queued-after)")" \
      && wait_job_finalized "$w" "$job_id" 180; then
      ok "node $w finalized a queued publication into its $kind graph (job $job_id)"
    else
      bad "node $w could not finalize a queued publication into its $kind graph after the upgrade: $LAST_ERROR"
    fi
    if share_draft "$w" "$g" "$(asset_name "$w" "$kind" draft)"; then
      ok "node $w shared the draft it wrote before the upgrade ($kind graph)"
    else
      bad "node $w could not share the draft it wrote before the upgrade ($kind graph): $LAST_ERROR"
    fi
    for reader in "$w" "$m"; do
      if [ "$reader" = "$w" ]; then who="writer node $w"; else who="member node $m"; fi
      expect "$EXPECT_AFTER" "$who reads the asset shared after the upgrade in node $w's $kind graph (shared memory)" "$reader" "$g" "$SWM" \
        "$(subject "$w" "$kind" shared-after)" "shared after the upgrade"
      expect "$EXPECT_AFTER" "$who reads the asset published after the upgrade in node $w's $kind graph (verified memory)" "$reader" "$g" "$VM" \
        "$(subject "$w" "$kind" asset-after)" "asset published after the upgrade"
      expect "$EXPECT_AFTER" "$who reads the publication queued after the upgrade in node $w's $kind graph (verified memory)" "$reader" "$g" "$VM" \
        "$(subject "$w" "$kind" queued-after)" "queued after the upgrade"
      expect "$EXPECT_AFTER" "$who reads the draft shared after the upgrade in node $w's $kind graph (shared memory)" "$reader" "$g" "$SWM" \
        "$(subject "$w" "$kind" draft)" "draft written before the upgrade"
    done
    expect_updated "$EXPECT_AFTER" "$w" "$m" "$kind" "$g" "asset version 3, updated after the upgrade"
  done
done

step "5. every write arrives (up to ${RECEIVE_WAIT_S}s)"
if check_state after-upgrade "$EXPECT_AFTER" "$RECEIVE_WAIT_S"; then
  ok "all $(wc -l < "$EXPECT_AFTER" | tr -d ' ') reads hold on the upgraded network"
else
  bad "$(grep -c -v '^ok ' "$RESULTS/after-upgrade.log") of $(wc -l < "$EXPECT_AFTER" | tr -d ' ') reads do not hold on the upgraded network (results: $RESULTS/after-upgrade.results.json)"
fi

if [ -s "$SET_ASIDE" ]; then
  step "5. the shares that $FROM_REF did not bring, read on the upgraded network (informational)"
  check_state set-aside "$SET_ASIDE" 30 || say "  still missing after the upgrade; not judged"
fi

# Informational, never part of the verdict: what each node logged since it came
# up on the build under test. A pass with hundreds of errors is worth a look.
step "log lines since each node's last start (informational)"
for n in $(seq 1 "$NUM_NODES"); do
  counts="$(LOG="$DEVNET_DIR/node$n/daemon.log" node -e '
    const lines = require("fs").readFileSync(process.env.LOG, "utf8").split("\n");
    let start = 0;
    for (let i = lines.length - 1; i >= 0; i--) if (/Starting DKG (core|edge) node/.test(lines[i])) { start = i; break; }
    const since = lines.slice(start);
    const ending = (suffix) => since.filter((line) => line.endsWith(suffix)).length;
    const restarts = since.filter((line) => line.includes("terminating server for supervised recovery")).length;
    process.stdout.write(`errors=${ending("[ERROR]")} warnings=${ending("[WARN]")} store-restarts=${restarts}`);' 2>/dev/null)"
  say "  node $n ($(backend_label "$n")): ${counts:-log not readable}"
  printf 'node%s\t%s\n' "$n" "${counts:-unreadable}" >> "$RESULTS/log-counts-after-upgrade.tsv"
done

echo
say "──────── SUMMARY ────────"
say "from $FROM_REF (${FROM_COMMIT:0:9}) to ${NEW_COMMIT:0:9}; checks passed=$PASS failed=$FAIL; $(( $(date +%s) - BEGAN ))s; results: $RESULTS"
if [ -s "$RESULTS/tolerated-reads.tsv" ]; then
  say "note: reads before the next update that also returned the version an updated asset was published with (tolerated, see the header): $(tr '\t\n' '= ' < "$RESULTS/tolerated-reads.tsv")"
fi
if [ -s "$SET_ASIDE" ]; then
  say "note: not judged, because $FROM_REF itself did not bring it: $(paste -sd ';' "$RESULTS/set-aside.labels")"
fi
if [ "$FAIL" -eq 0 ]; then
  # In the complete run a restart of the same build may not count as an upgrade.
  if [ "$CONTROL" = "1" ] && [ "${DEVNET_UPGRADE_CONTROL_SKIPS:-0}" = "1" ]; then say "SKIP: the restart of the same build went well, but no upgrade was tested"; exit 3; fi
  if [ "$CONTROL" = "1" ]; then say "PASS (control: the build under test restarted on its own data)"; else say "PASS (upgrade from $FROM_REF)"; fi
  exit 0
fi
say "SOME CHECKS FAILED"
exit 1
