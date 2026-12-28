#!/usr/bin/env bash
# run-phase.sh PHASE: one phase of the network scripts on a fresh six-node devnet, on a hosted Linux runner. Trial branch only.
# Results in $OUT/results.txt and at the end of the job's log; one log per script; the nodes' logs in $OUT/nodes.
set -o pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); LIVE=$ROOT/devnet/live; OUT=${OUT:-$ROOT/out}; mkdir -p "$OUT"; cd "$ROOT" || exit 2
export DEVNET_RPC_BUDGET=shipped DEVNET_ENABLE_PUBLISHER=1 DEVNET_BLAZEGRAPH_PORT=19999 DEVNET_NODE_READY_TIMEOUT=600 NO_COLOR=1
PHASE=${1:?phase}; PHASE=${PHASE%.[0-9]}; BAD=; HOLDER= # "edge-join.2" is the second machine with the phase edge-join
note() { echo "$(date -u +%H:%M:%SZ) $*" | tee -a "$OUT/results.txt"; }
# The devnet prints local bearer tokens. They stay out of logs and artifacts.
mask() { sed -E '/[Tt]oken:|[Bb]earer /d'; }
save_logs() {
  local n b f; for n in .devnet/node[0-9]*; do [ -d "$n" ] || continue; b=${n##*/}; mkdir -p "$OUT/nodes/$b"
    for f in "$n"/daemon.log*; do [ -f "$f" ] && mask < "$f" > "$OUT/nodes/$b/${f##*/}"; done; done
  # Suites that add nodes of their own keep those nodes' logs in a folder of their run.
  find .devnet -mindepth 2 -maxdepth 6 -type f \( -name 'daemon.log*' -o -name '*.log' \) -not -path '.devnet/node[0-9]*' -not -path '.devnet/hardhat/*' 2>/dev/null | head -80 | while read -r f; do b=${f#.devnet/}; mkdir -p "$OUT/nodes/$(dirname "$b")"; mask < "$f" > "$OUT/nodes/$b"; done
  for f in deploy.log deploy-1.log; do [ -f ".devnet/hardhat/$f" ] && mkdir -p "$OUT/nodes/chain" && cp ".devnet/hardhat/$f" "$OUT/nodes/chain/"; done; return 0
}
finish() {
  save_logs; timeout 300 ./scripts/devnet.sh stop 2>&1 | mask > "$OUT/devnet-stop.log"; [ -n "$HOLDER" ] && kill "$HOLDER" 2>/dev/null
  note "DONE $PHASE, failed:${BAD:- nothing}"
  { echo "### $PHASE"; echo '```'; tail -120 "$OUT/results.txt"; echo '```'; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  [ -z "$BAD" ]
}
start_devnet() {
  # A machine that has just started can need more than the three seconds devnet.sh gives Docker, and nodes 3 and 4 then get no Blazegraph.
  local i; for i in $(seq 1 40); do timeout 10 docker info > /dev/null 2>&1 && break; sleep 3; done
  # The chains of our networks have Multicall3, a new Hardhat chain has not: without it no node can bundle its reads.
  [ -n "$MULTICALL3" ] && { node "$LIVE/multicall3.mjs" "$ROOT" > "$OUT/multicall3.log" 2>&1 & }
  timeout --kill-after=60 1800 ./scripts/devnet.sh start 6 2>&1 | mask > "$OUT/devnet-start.log"
  [ "${PIPESTATUS[0]}" = 0 ] || { note "the devnet did not start"; tail -25 "$OUT/devnet-start.log"; BAD="$BAD start"; finish; exit 1; }
  grep -q 'nodes 3-4: blazegraph' "$OUT/devnet-start.log" || note "ATTENTION: nodes 3 and 4 run without Blazegraph"
  [ -n "$MULTICALL3" ] && note "$(cat "$OUT/multicall3.log") / again after the start: $(node "$LIVE/multicall3.mjs" "$ROOT" 2>&1 | tail -1)"
  note "devnet up: $(grep -oE 'node[0-9]+.{0,40}(oxigraph-server|blazegraph|sparql-http)' "$OUT/devnet-start.log" | sort -u | head -6 | tr '\n' ';')"
}
# A new Edge with an empty store joins the public graph; stopped afterwards, so that the next one finds the same network.
join_fresh() {
  DEVNET_ADDNODE_CONFIG_OVERRIDES="{\"store\":{\"backend\":\"oxigraph-server\",\"options\":{\"port\":$((7900 + $1))}}}" timeout 900 ./scripts/devnet.sh addnode "$1" edge 2>&1 | mask > "$OUT/addnode-$1.log"
  run "join-$1" 1800 node $K --a 9205,.devnet/node5 --b "$((9200 + $1)),.devnet/node$1" --label "join$1" --out $R --parts join
  timeout 120 ./scripts/devnet.sh stop-node "$1" 2>&1 | mask > "$OUT/stop-$1.log"
}
SHOW='RESULT|WRONG|REFUSED|missed|FAIL|XPASS|✗|×|Tests |=== SUMMARY|\[#[0-9]+\]|DIFFERENT|NO ANSWER|AssertionError|Error:|PACE |BACK |COUNT |NUMBERS '
run() {
  local name=$1 s=$2 b rc; shift 2; b=$(date +%s); echo "::group::$name"
  timeout --kill-after=120 "$s" "$@" 2>&1 | mask | sed -E 's/\x1b\[[0-9;]*m//g' > "$OUT/$name.log"; rc=${PIPESTATUS[0]}; tail -60 "$OUT/$name.log" | cut -c1-600; echo "::endgroup::"
  [ "$rc" = 0 ] || BAD="$BAD $name"
  note "$name: exit $rc after $(( $(date +%s) - b )) s"; grep -E "$SHOW" "$OUT/$name.log" | tail -30 | cut -c1-500 | sed 's/^/          /' | tee -a "$OUT/results.txt"
}
live() { local name=$1 s=$2; shift 2; run "$name${TAG:-}" "$s" node "$LIVE/$name.mjs" --devnet "$ROOT/.devnet" "$@"; }
# The scripts that add a node 7 keep its log in out/ before they remove its folder.
added_node_log() { [ -f "$ROOT/out/node7-daemon.log" ] || return 0; mkdir -p "$OUT/nodes/node7"; mask < "$ROOT/out/node7-daemon.log" > "$OUT/nodes/node7/daemon.log"; }
restarts() {
  local n P; timeout 1200 node "$LIVE/swm-restart.mjs" setup --devnet .devnet --state "$OUT/restart-state.json" > "$OUT/restart-setup.log" 2>&1 || BAD="$BAD restart-setup"; note "restarts, setup: $(tail -1 "$OUT/restart-setup.log")"
  for n in 1 3 5 2 6; do
    node "$LIVE/swm-restart.mjs" watch --devnet .devnet --state "$OUT/restart-state.json" --node $n --max 600 > "$OUT/restart-watch-node$n.log" 2>&1 & P=$!; sleep 1
    timeout 700 ./scripts/devnet.sh restart-node $n 2>&1 | mask > "$OUT/restart-node$n.log"; [ "${PIPESTATUS[0]}" = 0 ] || note "node$n: the restart command failed"
    wait $P || BAD="$BAD restart-node$n"; note "$(tail -1 "$OUT/restart-watch-node$n.log" | cut -c1-900)"
  done
}
# Kills the chain once, three seconds into the first deployment.
break_first_deployment() {
  local i log=.devnet/hardhat/deploy.log pid
  for i in $(seq 1 1200); do [ -s "$log" ] && break; sleep 0.5; done
  [ -s "$log" ] || { echo "no deployment seen"; return 1; }
  sleep 3; pid=$(cat .devnet/hardhat.pid 2>/dev/null)
  ps -o command= -p "${pid:-0}" 2>/dev/null | grep -q "hardhat.* node" || { echo "no chain process to kill"; return 1; }
  kill -9 "$pid"; echo "killed the chain in the middle of the deployment"
}
# The waits for assets that nobody has, from hours to minutes, in this build only: before a node starts, and never in the release before.
short_waits() { node "$LIVE/missing-assets-live.mjs" --shorten --tree "$ROOT" > "$OUT/short-waits.log" 2>&1 && { note "short waits: $(tr '\n' ';' < "$OUT/short-waits.log")"; return 0; }; note "$(tail -1 "$OUT/short-waits.log")"; BAD="$BAD short-waits"; finish; exit 1; }
# Some nodes run the release before ($OLD_REF). The devnet builds it itself, once; the contracts are not needed for that.
old_nodes() {
  local n; OLD=${OLD_REF:-v10.2.5}; DEVNET_VERSION_LAYOUT=all:current; for n in "$@"; do DEVNET_VERSION_LAYOUT="$DEVNET_VERSION_LAYOUT,$n:$OLD"; done; export DEVNET_VERSION_LAYOUT
  git fetch -q --depth 1 origin "refs/tags/$OLD:refs/tags/$OLD" 2>/dev/null
  if DKG_SKIP_EVM_BUILD=1 timeout --kill-after=60 2400 ./scripts/devnet.sh prepare-version "$OLD" > "$OUT/old-version.log" 2>&1; then note "nodes $* run $OLD"
  else note "the build of $OLD failed"; tail -30 "$OUT/old-version.log" | cut -c1-400; BAD="$BAD old-version"; finish; exit 1; fi
}
# A private graph between an owner on node 5 and a member on node 6: joining on request around restarts, late members, and joining without a request.
mixed_private() {
  run private-cg-membership-recovery 1200 node scripts/devnet-test-private-cg-membership-recovery.mjs
  run rfc38-late-joiner 1200 ./scripts/devnet-test-rfc38-late-joiner.sh
  run listed-member-join 1800 node scripts/devnet-test-listed-member-join.mjs
}
# OpenClaw from npm and the newer Node it needs, in a temporary folder: $CLAW (holds node_modules/openclaw) and $NODE24. The network itself stays on its own Node.
openclaw_parts() {
  local v file want; CLAW=$(mktemp -d "${RUNNER_TEMP:-/tmp}/openclaw.XXXXXX"); NODE24=
  for v in $(ls -d "${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"/node/24.*/x64/bin/node 2>/dev/null | sort -rV); do "$v" -e 'const [a, b] = process.versions.node.split("."); process.exit(a === "24" && +b >= 16 ? 0 : 1)' && { NODE24=$v; break; }; done
  if [ -z "$NODE24" ]; then
    curl -fsSL --retry 5 https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$CLAW/sums"; read -r want file < <(grep -E 'node-v24\.[0-9.]+-linux-x64\.tar\.xz$' "$CLAW/sums")
    curl -fsSL --retry 5 "https://nodejs.org/dist/latest-v24.x/$file" -o "$CLAW/$file" && echo "$want  $CLAW/$file" | sha256sum -c - > /dev/null && mkdir "$CLAW/node24" && tar -xJf "$CLAW/$file" -C "$CLAW/node24" --strip-components=1 && NODE24=$CLAW/node24/bin/node
  fi
  [ -x "$NODE24" ] || { note "no Node 24.16 or newer"; BAD="$BAD openclaw-parts"; finish; exit 1; }
  (cd "$CLAW" && echo '{"private":true}' > package.json && PATH="$(dirname "$NODE24"):$PATH" timeout 900 npm install --no-audit --no-fund --loglevel=error "openclaw@${OPENCLAW_VERSION:-2026.12.21}") > "$OUT/openclaw-install.log" 2>&1 && [ -f "$CLAW/node_modules/openclaw/openclaw.mjs" ] || { note "OpenClaw could not be installed: $(tail -3 "$OUT/openclaw-install.log" | tr '\n' ' ')"; BAD="$BAD openclaw-parts"; finish; exit 1; }
  note "OpenClaw $(node -p "require('$CLAW/node_modules/openclaw/package.json').version") on Node $("$NODE24" -v)"
}
# The adapter as it was in 10.2.6, before chats of single agents, built beside today's: $OLD_ADAPTER.
older_adapter() {
  local ref=${OLD_ADAPTER_REF:-ec423687fb05ef3e4c5c79c3d4b79c39929df0fe}; OLD_ADAPTER=$ROOT/packages/adapter-openclaw-old
  { git fetch -q --depth 1 origin "$ref" && rm -rf "$OLD_ADAPTER" && mkdir "$OLD_ADAPTER" && git archive "$ref" packages/adapter-openclaw | tar -x -C "$OLD_ADAPTER" --strip-components=2 && cp -a packages/adapter-openclaw/node_modules "$OLD_ADAPTER/node_modules" && (cd "$OLD_ADAPTER" && npx tsc -p tsconfig.json); } > "$OUT/older-adapter.log" 2>&1
  [ -f "$OLD_ADAPTER/dist/index.js" ] && { note "the older adapter is built"; return 0; }; note "the older adapter could not be built: $(tail -3 "$OUT/older-adapter.log" | tr '\n' ' ')"; BAD="$BAD older-adapter"; finish; exit 1
}
openclaw_live() { live openclaw-live 2700 --tree "$ROOT" --openclaw "$CLAW" --node24 "$NODE24" --out "$OUT/openclaw" "$@"; grep -E ' (told|NOT TESTED) ' "$OUT/openclaw-live.log" | cut -c1-900 | sed 's/^/          /' | tee -a "$OUT/results.txt"; }
trap 'BAD="$BAD stopped"; finish; exit 143' TERM INT
# "mktemp -d -t name" works on macOS only; Linux wants a pattern.
sed -i -E 's/(mktemp -d -t [a-z0-9-]+)\)/\1.XXXXXX)/' scripts/devnet-*.sh
note "$PHASE on $(git log -1 --format=%h), $(nproc) processors"
case $PHASE in
  union) start_devnet; live union-live 1200 --expect fixed; live update-view-live 1200 --expect fixed;;
  # The same questions on the release before, where some of them miss assets or show an old value: passes when they still do.
  view) start_devnet; live update-view-live 1200 --expect fixed;;
  before) start_devnet; live union-live 1200 --expect old; live update-view-live 1200 --expect old;;
  early) start_devnet; live early-share-live 3600;;
  assets) start_devnet; run ka-lifecycle-cli 2400 pnpm test:devnet:ka-lifecycle-cli; run pr1385-subgraph-rs 1800 pnpm test:devnet:pr1385-subgraph-rs;;
  funds) start_devnet; live funds-live 2400 --tree "$ROOT" --expect fixed; run issue-1573-fundability 900 ./scripts/devnet-test-issue-1573-publish-fundability.sh;;
  # Which private parts every node may read: the list on Blazegraph and on an Oxigraph server with 40,000 assets, then on two nodes.
  open-list) start_devnet; live open-list-live 720 --tree "$ROOT";;
  late) start_devnet; live late-publish-live 2700 --tree "$ROOT" --expect fixed; added_node_log; run issue-1562-receipt-timeout 900 ./scripts/devnet-test-issue-1562-receipt-timeout.sh;;
  # The transaction that registers a graph is lost, or arrives late: one registration and one deposit in the end.
  open-registration) start_devnet; live open-registration-live 1500 --tree "$ROOT" --expect fixed; added_node_log;;
  open-registration-old) start_devnet; live open-registration-live 1500 --tree "$ROOT" --expect old; added_node_log;;
  # A marketplace payment whose answer is lost is paid once: an offer's extension, a plan's top-up, a top-up without a key. The old phase needs a tree from before both changes.
  paid-once) start_devnet; live paid-once-live 2400 --tree "$ROOT" --expect fixed;;
  paid-once-old) start_devnet; live paid-once-live 2400 --tree "$ROOT" --expect old;;
  subscribe-owner) start_devnet; live subscribe-owner-live 1500 --tree "$ROOT" --expect fixed; added_node_log;;
  subscribe-owner-old) start_devnet; live subscribe-owner-live 1500 --tree "$ROOT" --expect old; added_node_log;;
  # The scripts that were brought up to what the node does now.
  sharing-scripts) start_devnet; run issue-1585-named-ka-swm 3600 ./scripts/devnet-test-issue-1585-named-ka-swm.sh; run swm-recovery 900 ./scripts/devnet-test-swm-recovery.sh;;
  receipt) start_devnet; for i in 1 2 3; do run issue-1562-receipt-timeout-$i 900 ./scripts/devnet-test-issue-1562-receipt-timeout.sh; done;;
  sync-proof) start_devnet; run public-cg-sync-proof 3000 env DEVNET_DIR=.devnet API_PORT_BASE=9201 NUM_NODES=6 SKIP_OUTAGE=1 node devnet/public-cg-sync-proof/proof.mjs;;
  promotion) start_devnet; run one-graph-promotion 5400 node ./scripts/devnet-test-one-graph-promotion.mjs;;
  peers) start_devnet; run core-peers-features 3600 pnpm test:devnet:core-peers-features --reporter=default;;
  hash) start_devnet; run public-cg-hash-subscription 5400 pnpm test:devnet:public-cg-hash-subscription --reporter=default;;
  deploy)
    break_first_deployment > "$OUT/deploy-break.log" 2>&1 & P=$!; start_devnet; wait $P || BAD="$BAD deploy-break"
    note "$(cat "$OUT/deploy-break.log"); $(grep -c 'Starting the chain again' "$OUT/devnet-start.log") new chain"
    grep -q 'Starting the chain again' "$OUT/devnet-start.log" || BAD="$BAD deploy"
    sleep 60; run rpc-quiet-window 1800 pnpm test:devnet:rpc-quiet-window --reporter=default;;
  old-copies) start_devnet; live old-copies-live 1200 --tree "$ROOT" --expect fixed; TAG=-oxigraph; live old-copies-live 1200 --tree "$ROOT" --expect fixed --node 1;;
  old-shares) start_devnet; live old-shares-live 2400 --tree "$ROOT" --expect fixed; TAG=-oxigraph; live old-shares-live 2400 --tree "$ROOT" --expect fixed --node 1;;
  starts) start_devnet; live starts-live 4800 --tree "$ROOT" --expect fixed;;
  restarts) start_devnet; restarts;;
  hub) start_devnet; run hub-rotation-probe 1500 bash ./scripts/devnet-probe-hub-rotation.sh;;
  # Who writes first into somebody else's new public graph, and how long until that write is taken?
  first-write) start_devnet; live first-write-live 1320 --tree "$ROOT"; added_node_log;;
  # The same check on a network with a dozen graphs, after many Hub events, with every answer that isn't a 200 written down.
  hub-load|hub-load-2) start_devnet; live hub-live 1800 --tree "$ROOT"; run hub-rotation-probe 1500 bash ./scripts/devnet-probe-hub-rotation.sh;;
  # The check failed twice right after the sharing suite: the same order here, with every answer written down.
  after-sharing*)
    start_devnet; run issue-3251-member-sharing 5400 env API_PORT_BASE=${API_PORT_BASE:-9201} node ./scripts/devnet-test-issue-3251-member-sharing.mjs
    live hub-live 1800 --tree "$ROOT" --graphs 0 --rotations 5 --rounds 24; run hub-rotation-probe 1500 bash ./scripts/devnet-probe-hub-rotation.sh;;
  # All suites before it, and my questions in the check's own place.
  after-suites*)
    start_devnet; export OUT SKIP_SOAK=1 SKIP_UI=1; cp scripts/devnet-probe-hub-rotation.sh scripts/devnet-probe-hub-rotation.original.sh; cp "$LIVE/hub-check-in-suites.sh" scripts/devnet-probe-hub-rotation.sh; chmod +x scripts/devnet-probe-hub-rotation.sh
    run comprehensive 19000 env RESULTS_DIR="$OUT/comprehensive" ./scripts/devnet-comprehensive.sh
    grep -E '^\|' "$OUT/comprehensive/REPORT.md" 2>/dev/null | tee -a "$OUT/results.txt"
    grep -E "slow:|event [0-9]+:|slowest:|all:|RESULT|FAIL|lost readable" "$OUT/hub-live-in-suites.log" "$OUT/probe-in-suites.log" 2>/dev/null | cut -c1-300 | tee -a "$OUT/results.txt";;
  ports)
    # Another program holds port 9210, as it does on some computers: the suite's node 10 has to take another one.
    node -e "require('node:net').createServer().listen(9210, '127.0.0.1')" & HOLDER=$!; sleep 1
    start_devnet; run issue-3251-member-sharing 7200 node ./scripts/devnet-test-issue-3251-member-sharing.mjs
    grep -E 'gets API port|node numbers in use|feeder .* up|case 6, attempt|case [0-9] (PASS|FAIL) |NOT PASSED|Results \(t' "$OUT/issue-3251-member-sharing.log" | cut -c1-300 | sed 's/^/          /' | tee -a "$OUT/results.txt"
    grep -q 'node10 gets API port' "$OUT/issue-3251-member-sharing.log" || { note "node 10 got no other port"; BAD="$BAD port-9210"; };;
  # Many publishes in a row into a private graph: how long until two members hold them all? One of them reads the chain through an endpoint with a request limit.
  burst) start_devnet; live private-burst-live 1800 --tree "$ROOT" --expect fixed;;
  burst-slow) start_devnet; live private-burst-live 1800 --tree "$ROOT" --expect fixed --rpc-delay 40;;
  burst-old) start_devnet; live private-burst-live 1800 --tree "$ROOT" --expect old;;
  # Names of shares whose time is up. For two minutes every node removes shares after 20 seconds, so nothing else runs beside it.
  # Does a public asset survive when its author goes offline right after publishing, and can it be updated soon after its first publish?
  gone-author) start_devnet; live gone-author-live 3900 --tree "$ROOT" --expect fixed --only 2,6,20;;
  gone-author-updates) start_devnet; live gone-author-live 3900 --tree "$ROOT" --expect fixed --only updates;;
  gone-author-old) start_devnet; live gone-author-live 3900 --tree "$ROOT" --expect old --only 2,6,20;;
  gone-author-updates-old) start_devnet; live gone-author-live 3900 --tree "$ROOT" --expect old --only updates;;
  gone-author-stopped) start_devnet; live gone-author-live 3900 --tree "$ROOT" --expect old --only 6 --cores-catalog off;;
  # How often do two nodes ask each other for assets that neither has, and how soon do they get them once a node that has them is back: an author, or a Core that only signed?
  missing-assets) short_waits; start_devnet; live missing-assets-live 3300 --tree "$ROOT";;
  missing-assets-core) short_waits; start_devnet; live missing-assets-live 3300 --tree "$ROOT" --back 3;;
  # The same with node 1 on the release before: its pace beside node 6's.
  missing-assets-mixed|mixed-missing-assets) old_nodes 1; short_waits; start_devnet; live missing-assets-live 3300 --tree "$ROOT" --old 1;;
  mixed-missing-assets-edge) old_nodes 6; short_waits; start_devnet; live missing-assets-live 3300 --tree "$ROOT" --old 6;;
  expired-names) start_devnet; live expired-names-live 1500 --tree "$ROOT" --expect fixed;;
  expired-names-oxigraph) start_devnet; live expired-names-live 1500 --tree "$ROOT" --expect fixed --node 1;;
  expired-names-edge) start_devnet; live expired-names-live 1500 --tree "$ROOT" --expect fixed --node 5;;
  expired-names-old) start_devnet; live expired-names-live 1500 --tree "$ROOT" --expect old;;
  # Nodes on the release before beside nodes on this one. Two Cores: updates and restarts. A Core and an Edge: names of expired shares.
  mixed) old_nodes 2 4; start_devnet; live update-view-live 1200 --expect fixed; restarts;;
  mixed-names) old_nodes 4 6; start_devnet; live expired-names-live 1500 --tree "$ROOT" --expect fixed;;
  # A private graph: both members on the release before, then its publisher. These only report how long the members need.
  mixed-members) old_nodes 3 6; start_devnet; live private-burst-live 1800 --tree "$ROOT" --expect old;;
  mixed-publisher) old_nodes 5; start_devnet; live private-burst-live 1800 --tree "$ROOT" --expect old;;
  # The same beside 10.2.6. Then the private graph of an owner (node 5) on this build with a member (node 6) on 10.2.6, and the other way round.
  mixed-26) export OLD_REF=v10.2.6; old_nodes 2 4; start_devnet; live update-view-live 1200 --expect fixed; restarts;;
  mixed-26-member) export OLD_REF=v10.2.6; old_nodes 3 6; start_devnet; mixed_private;;
  mixed-26-owner) export OLD_REF=v10.2.6; old_nodes 3 5; start_devnet; mixed_private;;
  # How often do the members of a private graph that isn't registered ask the chain whether it is, in quiet minutes? The control passes when they ask often.
  quiet-members) start_devnet; live quiet-members-live 2700 --tree "$ROOT" --expect fixed --settle 300 --minutes 10;;
  quiet-members-control) start_devnet; live quiet-members-live 2400 --tree "$ROOT" --expect old;;
  quiet-members-trace) start_devnet; live quiet-members-live 1500 --tree "$ROOT" --expect old --minutes 2;;
  # A catch-up while one, two, four or all of its peers have stopped answering without closing their connections, and one in a private graph whose owner is silent.
  slow-peers) start_devnet; live slow-peers-live 4500 --tree "$ROOT" --expect fixed; added_node_log;;
  slow-peers-old) start_devnet; live slow-peers-live 4500 --tree "$ROOT" --expect old; added_node_log;;
  slow-peers-short) start_devnet; live slow-peers-live 2400 --tree "$ROOT" --expect fixed --only none,four,four-open; added_node_log;;
  slow-peers-short-old) start_devnet; live slow-peers-live 2400 --tree "$ROOT" --expect old --only none,four,four-open; added_node_log;;
  # Four silent peers hold all places of a catch-up when its second pass is due. Node 7 gets room for more lists at once than by default, or the fourth would give its place back.
  slow-peers-places) start_devnet; live slow-peers-live 2400 --tree "$ROOT" --expect fixed --only none,places; added_node_log;;
  slow-peers-places-old) start_devnet; live slow-peers-live 2400 --tree "$ROOT" --expect old --only none,places; added_node_log;;
  # More shares of one author than the signed list has rows: 1,024 listed, 12 waiting, then an update, a publish and a time limit. The control passes when they do not arrive.
  # New content of an asset is shared while an earlier version of it waits for its block: first publish, update, queue, direct update.
  share-during-publish) start_devnet; live share-during-publish-live 4500 --tree "$ROOT" --expect fixed; added_node_log;;
  share-during-publish-old) start_devnet; live share-during-publish-live 4500 --tree "$ROOT" --expect old; added_node_log;;
  after-break-late|after-break-late-2) start_devnet; live after-break-live 9000 --tree "$ROOT" --rounds 1 --late 12 --graphs 4 --wait 40,25,55,70;;
  after-break|after-break-2) MULTICALL3=1; start_devnet; live after-break-live 7500 --tree "$ROOT" --rounds 6 --late 4 --graphs 4;;
  next-version) start_devnet; live share-during-publish-live 2400 --tree "$ROOT" --expect fixed --only 6,7; added_node_log;;
  next-version-old) start_devnet; live share-during-publish-live 2400 --tree "$ROOT" --expect old --only 6,7; added_node_log;;
  full-list) start_devnet; live full-list-live 18300 --tree "$ROOT" --expect fixed --members-minutes 120;;
  full-list-old) start_devnet; live full-list-live 18300 --tree "$ROOT" --expect old;;
  # Our adapter in a real OpenClaw beside node 5, with a stand-in for the model: chats of single agents, their memory, the hooks, a bridge that is away. Then the adapter of the release before.
  openclaw) openclaw_parts; start_devnet; openclaw_live;;
  openclaw-old) openclaw_parts; older_adapter; start_devnet; openclaw_live --old-adapter "$OLD_ADAPTER";;
  marketplace) start_devnet; run marketplace-flows 3600 pnpm test:devnet:marketplace-flows;;
  suites) start_devnet; export SKIP_SOAK=1; run comprehensive 19000 env RESULTS_DIR="$OUT/comprehensive" ./scripts/devnet-comprehensive.sh; grep -E '^\|' "$OUT/comprehensive/REPORT.md" 2>/dev/null | tee -a "$OUT/results.txt";;
  soak) start_devnet; export SOAK_ONLY=1; run soak 14000 env RESULTS_DIR="$OUT/comprehensive" ./scripts/devnet-comprehensive.sh; grep -E '^\|' "$OUT/comprehensive/REPORT.md" 2>/dev/null | tee -a "$OUT/results.txt";;
  # New Edges with empty stores join a public graph one after the other: three times 20 assets, then twice 120. Each is stopped before the next one.
  edge-join) MULTICALL3=1; start_devnet; ( while sleep 2; do curl -s -m 5 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}' http://127.0.0.1:8545 > /dev/null; done ) & HOLDER=$!; K=$LIVE/edge-kpis.mjs; R=$OUT/kpi; N="--a 9205,.devnet/node5 --b 9206,.devnet/node6"; run kpi-setup 900 node $K $N --label ci --out $R --parts setup
    run kpi-publish 1200 node $K $N --label ci --out $R --parts publish --count 20 --versions 0 --every 3; sleep 60; for n in 7 8 9; do join_fresh $n; done
    run kpi-publish-more 2400 node $K $N --label more --out $R --parts publish --count 100 --versions 0 --every 3; sleep 60; for n in 10; do join_fresh $n; done
    grep -hE 'join: (complete|NOT)' "$OUT"/join-*.log | tee -a "$OUT/results.txt";;
  edge-kpis-bare|edge-kpis) [ "$PHASE" = edge-kpis ] && MULTICALL3=1; start_devnet; K=$LIVE/edge-kpis.mjs; R=$OUT/kpi; N="--a 9205,.devnet/node5 --b 9206,.devnet/node6 --c 9203,.devnet/node3"; run kpi-setup 900 node $K $N --label ci --out $R --parts setup; run kpi-main 2700 node $K $N --label ci --out $R --parts publish,read,share,queries; DEVNET_ADDNODE_CONFIG_OVERRIDES='{"store":{"backend":"oxigraph-server","options":{"port":7907}}}' timeout 900 ./scripts/devnet.sh addnode 7 edge 2>&1 | mask > "$OUT/addnode.log"; run kpi-join 2100 node $K --a 9205,.devnet/node5 --b 9207,.devnet/node7 --label ci --out $R --parts join; G=$(node -p "require('$R/setup.json').publicGraph"); node $K --b 9207,.devnet/node7 --label ci-read-only --out $R --parts read,queries --watch-only --minutes 4 --graph "$G" --rpc http://127.0.0.1:8545 > "$OUT/kpi-watch.log" 2>&1 & W=$!; sleep 30; run kpi-more 1500 node $K $N --label ci-more --out $R --parts publish,read --count 5 --versions 2; wait $W || BAD="$BAD kpi-watch"; tail -30 "$OUT/kpi-watch.log"; run kpi-cost 300 node $K $N --label ci --out $R --parts cost; run kpi-cost-log 300 node $K --label ci-read-only --out $R --parts cost --log .devnet/node7/daemon.log --hours 1; run kpi-table 60 node $K table ci ci-more --out $R; run kpi-table-read-only 60 node $K table ci-read-only --out $R; cat "$OUT/kpi-table.log" "$OUT/kpi-table-read-only.log" | tee -a "$OUT/results.txt";;
  edge-read) start_devnet; K=$LIVE/edge-kpis.mjs; R=$OUT/kpi; N="--a 9205,.devnet/node5 --b 9206,.devnet/node6 --c 9203,.devnet/node3"; run kpi-setup 900 node $K $N --label ci --out $R --parts setup; run kpi-calm 1500 node $K $N --label calm --out $R --parts publish,read --count 30 --versions 0 --every 12; sleep 60; run kpi-brisk 1500 node $K $N --label brisk --out $R --parts publish,read --count 30 --versions 0 --every 6; run kpi-table 60 node $K table calm brisk --out $R; cat "$OUT/kpi-table.log" | tee -a "$OUT/results.txt";;
  *) note "unknown phase $PHASE"; BAD=" unknown";;
esac
finish
