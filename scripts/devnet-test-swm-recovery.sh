#!/usr/bin/env bash
#
# A member that missed an update of a shared asset has to end with the current
# value in place of the old one. A blind union would leave it with both.
#
# Part 1, a public graph. The member is off while the owner replaces "v1" with
# "v2", and comes back with its usual settings. Several ways bring it the new
# value there, and none waits for the test, so this part does not ask which one
# it was. Every read has to show exactly ["v1"] or exactly ["v2"], never both and
# never neither, and within a limit ["v2"], which then stays.
#
# Part 2, a private graph, for POST /api/context-graph/recover-shared-memory.
# Five things bring a returning member of a private graph up to date by
# themselves, and all five are out of the way here:
#   - the graph's signed catalog, which the member asks the owner for a few seconds
#     after its start: the member runs with the catalog's emergency switch on
#     (rfc64Catalog.rollout.killSwitch), as an operator would set it;
#   - its own catch-up from the owner: switched off for this start of the member
#     (DKG_SYNC_ON_CONNECT_ENABLED, DKG_SYNC_RECONCILER_ENABLED);
#   - the catch-up of a graph whose first one is not recorded yet, which a node
#     makes at its start whatever its settings are: the member goes off only after
#     its first catch-up is recorded;
#   - the owner's repeats of the share, kept in memory: the owner restarts;
#   - the owner's queue of undelivered messages, which survives the restart: a
#     node gives such a message up after 24 hours. The test makes the messages
#     25 hours old and waits until the owner has given them up. This is a member
#     that was away for longer than a day.
# So the member still reads ["v1"], for longer than the queue's 30 s cycle. Then
# it is told to recover from the owner and has to read exactly ["v2"]. The answer
# counts the assets the recovery wrote and those the member already held in that
# form: some written and none held, or something else was faster and the test fails.
#
# Run:  ./scripts/devnet.sh start 6 && ./scripts/devnet-test-swm-recovery.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
PUBLIC_GRAPH="${CONTEXT_GRAPH:-devnet-test}"
OWNER_NODE="${OWNER_NODE:-1}"
MEMBER_NODE="${MEMBER_NODE:-2}"
# Edges: a restart of node 1 would take the relay of all the others away.
PRIVATE_OWNER_NODE="${PRIVATE_OWNER_NODE:-5}"
PRIVATE_MEMBER_NODE="${PRIVATE_MEMBER_NODE:-6}"
ARRIVAL_LIMIT_S=180
# So many reads in a row have to show the new value.
SETTLED_READS=5
# How long a node may answer "not yet" beyond the time a value is watched for.
NOT_YET_LIMIT_S=120
SCHEMA_NAME="http://schema.org/name"
# One subject and one asset per run, so an earlier run's asset can't add a value.
RUN_ID="$(date +%s)-$RANDOM"
ROOT="urn:swm:recovery-root:$RUN_ID"
KA="rec-$RUN_ID"
V1='["v1"]'
V2='["v2"]'

log()  { echo "[swm-rec] $*"; }
fail() { echo "[swm-rec] FAIL: $*" >&2; exit 1; }
act()  { echo ""; echo "[swm-rec] === $1 ==="; }
# shellcheck source=devnet-lib.sh
. "$SCRIPT_DIR/devnet-lib.sh"
# The join helpers call api_call (body on stdout) and devnet_json_field.
api_call() { body_of "$(api "$@")"; }
# shellcheck source=devnet-publish-helpers.sh
. "$SCRIPT_DIR/devnet-publish-helpers.sh"
# shellcheck source=devnet-curated-join-helpers.sh
. "$SCRIPT_DIR/devnet-curated-join-helpers.sh"
# shellcheck source=devnet-upgrade-helpers.sh
. "$SCRIPT_DIR/devnet-upgrade-helpers.sh"

# Reads ----------------------------------------------------------------------
# read_values <node> <graph>: VALUES = every value of ROOT in the graph's shared
# memory, as a sorted JSON array. Returns 75 while a node that has just started
# says "not yet" (503 with `retryable: true`); any other refusal ends the test.
VALUES=''
read_values() {
  local query answer body
  query="$(CG="$2" R="$ROOT" P="$SCHEMA_NAME" node -e 'process.stdout.write(JSON.stringify({contextGraphId:process.env.CG,graphSuffix:"_shared_memory",sparql:`SELECT DISTINCT ?v WHERE { <${process.env.R}> <${process.env.P}> ?v }`}))')"
  answer="$(api "$1" POST /api/query "$query")"
  body="$(body_of "$answer")"
  [ "$(code_of "$answer")" = 503 ] && [ "$(field "$body" retryable)" = true ] && return 75
  [ "$(code_of "$answer")" = 200 ] || fail "node $1 did not answer the read: $answer"
  VALUES="$(printf '%s' "$body" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const j=JSON.parse(d);const b=j.result?.bindings??j.bindings;if(!Array.isArray(b))process.exit(1);console.log(JSON.stringify(b.map(r=>String(r.v?.value??r.v??"").replace(/^"|"$/g,"")).sort()))})')" \
    || fail "node $1 answered the read without a result: $body"
}

# arrives <node> <graph> <old> <new> <what>: every read shows exactly the old or
# exactly the new value, never the old one again after the new one, and
# SETTLED_READS reads in a row show the new one within ARRIVAL_LIMIT_S.
arrives() {
  local node="$1" graph="$2" old="$3" new="$4" what="$5" last='only "not yet"' old_reads=0 new_reads=0 began
  began="$(date +%s)"
  while :; do
    if read_values "$node" "$graph"; then
      last="$VALUES"
      case "$VALUES" in
        "$new") new_reads=$((new_reads + 1)) ;;
        "$old") [ "$new_reads" = 0 ] || fail "$what: node $node showed $new and then $old again"
                old_reads=$((old_reads + 1)) ;;
        *) fail "$what: node $node shows $VALUES, expected exactly $old or exactly $new" ;;
      esac
      [ "$new_reads" -lt "$SETTLED_READS" ] || { log "$what: node $node shows $new (after $old_reads reads of $old)"; return 0; }
    fi
    [ $(( $(date +%s) - began )) -lt "$ARRIVAL_LIMIT_S" ] \
      || fail "$what: node $node did not settle on $new within $ARRIVAL_LIMIT_S s, read last: $last"
    sleep 1
  done
}

# stays <node> <graph> <value> <seconds> <what>: every read of that time, and at
# least SETTLED_READS of them, shows exactly this value.
stays() {
  local node="$1" graph="$2" value="$3" seconds="$4" what="$5" reads=0 began elapsed
  began="$(date +%s)"
  while :; do
    if read_values "$node" "$graph"; then
      [ "$VALUES" = "$value" ] || fail "$what: node $node shows $VALUES, expected exactly $value (after $reads reads of it, $(( $(date +%s) - began )) s)"
      reads=$((reads + 1))
    fi
    elapsed=$(( $(date +%s) - began ))
    [ "$elapsed" -lt "$seconds" ] || [ "$reads" -lt "$SETTLED_READS" ] || { log "$what: node $node shows $value ($reads reads)"; return 0; }
    [ "$elapsed" -lt $((seconds + NOT_YET_LIMIT_S)) ] || fail "$what: node $node answered only $reads reads in $elapsed s"
    sleep 1
  done
}

# Writes ---------------------------------------------------------------------
# replace_value <node> <graph> <value>: reopens the shared asset, drops the draft
# made from it and shares the same asset with other content. A second asset that
# names the same subject would add a value, not replace one.
replace_value() {
  local body answer
  body="$(ID="$2" node -e 'process.stdout.write(JSON.stringify({contextGraphId:process.env.ID,layer:"swm",onConflict:"replace"}))')"
  answer="$(api "$1" POST "/api/knowledge-assets/$KA/wm/pull-from" "$body")"
  created "$(code_of "$answer")" || fail "node $1 could not reopen the shared asset: $answer"
  answer="$(api "$1" POST "/api/knowledge-assets/$KA/wm/discard" "{\"contextGraphId\":\"$2\"}")"
  created "$(code_of "$answer")" || fail "node $1 could not drop the reopened draft: $answer"
  share_statement "$1" "$2" "$KA" "$ROOT" "$3" || fail "node $1 could not share $3"
}

# queued_shares <node> <peer id> [age]: how many shares the stopped or running
# node keeps for that peer. With `age` it first makes them 25 hours old.
queued_shares() {
  ( cd "$REPO_ROOT/packages/cli" && DB="$DEVNET_HOME/node$1/node-ui.db" PEER="$2" AGE="${3:-}" PROTOCOL="$PROTOCOL_SWM_UPDATE" node --input-type=module <<'NODE'
import Database from 'better-sqlite3';
const { DB, PEER, PROTOCOL, AGE } = process.env;
const db = new Database(DB, { readonly: !AGE, fileMustExist: true });
if (AGE) db.prepare('UPDATE protocol_outbox SET first_failure_at = ? WHERE peer_id = ? AND protocol = ?').run(Date.now() - 25 * 3600 * 1000, PEER, PROTOCOL);
process.stdout.write(String(db.prepare('SELECT COUNT(*) AS n FROM protocol_outbox WHERE peer_id = ? AND protocol = ?').get(PEER, PROTOCOL).n));
db.close();
NODE
  )
}

# Nodes ----------------------------------------------------------------------
# Whatever happens, every node this test stopped runs again with its usual
# settings and is connected to the others: the next test counts on that.
TOUCHED=''
back_to_usual() {
  local n config missing=''
  for n in $TOUCHED; do
    config="$DEVNET_HOME/node$n/config.json"
    if [ -f "$config.usual" ] && ! mv "$config.usual" "$config"; then missing="$missing $n"; fi
    "$SCRIPT_DIR/devnet.sh" restart-node "$n" >/dev/null 2>&1
    rejoin_node "$n" || missing="$missing $n"
  done
  # Every node had its turn; the ones that failed get another one at the exit.
  TOUCHED="$missing"
  [ -z "$missing" ]
}
trap 'result=$?; back_to_usual || { echo "[swm-rec] FAIL: a node is not back in the network" >&2; result=1; }; exit $result' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

stop_node() {
  local _
  TOUCHED="$TOUCHED $1"
  "$SCRIPT_DIR/devnet.sh" stop-node "$1" >/dev/null || fail "could not stop node $1"
  for _ in $(seq 1 30); do node_up "$1" || return 0; sleep 1; done
  fail "node $1 still answers after its stop"
}
# catalog_off <node>: the stopped node starts without the signed catalog, until back_to_usual.
catalog_off() {
  local config="$DEVNET_HOME/node$1/config.json"
  cp -p "$config" "$config.usual" && CONFIG="$config" node -e '
    const fs = require("fs");
    const config = JSON.parse(fs.readFileSync(process.env.CONFIG, "utf8"));
    config.rfc64Catalog = { ...config.rfc64Catalog, rollout: { ...config.rfc64Catalog?.rollout, killSwitch: true } };
    fs.writeFileSync(process.env.CONFIG, JSON.stringify(config, null, 2));'
}
# wait_synced <node> <graph>: the node has recorded its first catch-up of the graph.
wait_synced() {
  local _ state=''
  for _ in $(seq 1 90); do
    state="$(body_of "$(api "$1" GET /api/context-graph/subscriptions)")"
    printf '%s' "$state" | CG="$2" node -e '
      let d = ""; process.stdin.on("data", (c) => { d += c; }).on("end", () => {
        const row = JSON.parse(d).subscriptions.find((entry) => entry.contextGraphId === process.env.CG);
        process.exit(row?.synced === true ? 0 : 1);
      });' 2>/dev/null && return 0
    sleep 2
  done
  fail "node $1 did not record its catch-up of $2 within 180 s: $state"
}
peer_of()  { field "$(body_of "$(api "$1" GET /api/agent/identity)")" peerId; }
agent_of() { field "$(body_of "$(api "$1" GET /api/agent/identity)")" agentAddress; }

for n in "$OWNER_NODE" "$MEMBER_NODE" "$PRIVATE_OWNER_NODE" "$PRIVATE_MEMBER_NODE"; do
  node_up "$n" || fail "node $n does not answer; start a six-node devnet first"
done
DEVNET_HOME="$(cd "$DEVNET_DIR" && pwd)"
PROTOCOL_SWM_UPDATE="$(protocol_const PROTOCOL_SWM_UPDATE)"
[ -n "$PROTOCOL_SWM_UPDATE" ] || fail "the name of the share protocol is not available"

# Part 1 ---------------------------------------------------------------------
act "public graph $PUBLIC_GRAPH: node $OWNER_NODE shares v1 with node $MEMBER_NODE"
for n in "$OWNER_NODE" "$MEMBER_NODE"; do
  subscribe "$n" "$PUBLIC_GRAPH" || fail "node $n could not subscribe: $LAST_ERROR"
done
share_statement "$OWNER_NODE" "$PUBLIC_GRAPH" "$KA" "$ROOT" v1 || fail "node $OWNER_NODE could not share v1"
arrives "$MEMBER_NODE" "$PUBLIC_GRAPH" '[]' "$V1" "first share"

act "public graph: the member is off while v2 replaces v1"
stop_node "$MEMBER_NODE"
replace_value "$OWNER_NODE" "$PUBLIC_GRAPH" v2
stays "$OWNER_NODE" "$PUBLIC_GRAPH" "$V2" 5 "owner after the update"

act "public graph: the member comes back with its usual settings"
"$SCRIPT_DIR/devnet.sh" start-node "$MEMBER_NODE" >/dev/null || fail "could not start node $MEMBER_NODE"
arrives "$MEMBER_NODE" "$PUBLIC_GRAPH" "$V1" "$V2" "member after its return"
rejoin_node "$MEMBER_NODE" || fail "node $MEMBER_NODE is not connected to every node"
stays "$MEMBER_NODE" "$PUBLIC_GRAPH" "$V2" 20 "member, connected to all"
TOUCHED=''

# Part 2 ---------------------------------------------------------------------
OWNER_AGENT="$(agent_of "$PRIVATE_OWNER_NODE")"; OWNER_PEER="$(peer_of "$PRIVATE_OWNER_NODE")"
MEMBER_AGENT="$(agent_of "$PRIVATE_MEMBER_NODE")"; MEMBER_PEER="$(peer_of "$PRIVATE_MEMBER_NODE")"
[ -n "$OWNER_AGENT" ] && [ -n "$OWNER_PEER" ] && [ -n "$MEMBER_AGENT" ] && [ -n "$MEMBER_PEER" ] || fail "a node did not report its agent and peer"
PRIVATE_GRAPH="$OWNER_AGENT/swm-recovery-$RUN_ID"
act "private graph: node $PRIVATE_OWNER_NODE shares v1 with node $PRIVATE_MEMBER_NODE"
create_graph "$PRIVATE_OWNER_NODE" "$PRIVATE_GRAPH" "recovery $RUN_ID" 1 0 "[\"$OWNER_AGENT\",\"$MEMBER_AGENT\"]" \
  || fail "the private graph was not registered: $LAST_ERROR"
devnet_join_curated_member "$PRIVATE_MEMBER_NODE" "$PRIVATE_OWNER_NODE" "$PRIVATE_GRAPH" "$MEMBER_AGENT" \
  || fail "node $PRIVATE_MEMBER_NODE could not join the private graph"
share_statement "$PRIVATE_OWNER_NODE" "$PRIVATE_GRAPH" "$KA" "$ROOT" v1 || fail "node $PRIVATE_OWNER_NODE could not share v1"
arrives "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH" '[]' "$V1" "first private share"

act "private graph: the member is off while v2 replaces v1, for more than a day"
wait_synced "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH"
stop_node "$PRIVATE_MEMBER_NODE"
replace_value "$PRIVATE_OWNER_NODE" "$PRIVATE_GRAPH" v2
stop_node "$PRIVATE_OWNER_NODE"
queued="$(queued_shares "$PRIVATE_OWNER_NODE" "$MEMBER_PEER" age)" || fail "could not read the owner's queue"
log "the owner has $queued undelivered shares for the member, now 25 hours old"
"$SCRIPT_DIR/devnet.sh" start-node "$PRIVATE_OWNER_NODE" >/dev/null || fail "could not start node $PRIVATE_OWNER_NODE"
rejoin_node "$PRIVATE_OWNER_NODE" || fail "node $PRIVATE_OWNER_NODE is not connected to every node"
for _ in $(seq 1 60); do
  queued="$(queued_shares "$PRIVATE_OWNER_NODE" "$MEMBER_PEER")" || fail "could not read the owner's queue"
  [ "$queued" = 0 ] && break
  sleep 3
done
[ "$queued" = 0 ] || fail "the owner still keeps $queued shares that are 25 hours old"
stays "$PRIVATE_OWNER_NODE" "$PRIVATE_GRAPH" "$V2" 5 "owner after its restart"

act "private graph: the member comes back without its own catch-up and without the catalog"
catalog_off "$PRIVATE_MEMBER_NODE" || fail "could not change the settings of node $PRIVATE_MEMBER_NODE"
DKG_SYNC_ON_CONNECT_ENABLED=0 DKG_SYNC_RECONCILER_ENABLED=0 \
  "$SCRIPT_DIR/devnet.sh" start-node "$PRIVATE_MEMBER_NODE" >/dev/null || fail "could not start node $PRIVATE_MEMBER_NODE"
rejoin_node "$PRIVATE_MEMBER_NODE" || fail "node $PRIVATE_MEMBER_NODE is not connected to every node"
stays "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH" "$V1" 45 "member before the recovery (with $V2 here something else brought it, and the recovery can't be judged)"

act "private graph: the member recovers from the owner"
body="{\"contextGraphId\":\"$PRIVATE_GRAPH\",\"remotePeerId\":\"$OWNER_PEER\"}"
stays "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH" "$V1" 0 "member right before the recovery"
answer="$(api "$PRIVATE_MEMBER_NODE" POST /api/context-graph/recover-shared-memory "$body")"
log "answer: $(printf '%s' "$answer" | tr '\n' ' ')"
[ "$(code_of "$answer")" = 200 ] || fail "the recovery was refused"
[ "$(field "$(body_of "$answer")" completed)" = true ] || fail "the recovery did not complete"
written="$(field "$(body_of "$answer")" replacedGraphs)"; held="$(field "$(body_of "$answer")" alreadyHeldGraphs)"
[ "${written:-0}" -ge 1 ] && [ "$held" = 0 ] \
  || fail "the recovery counts ${written:-no} assets written, expected at least 1, and ${held:-no} already held, expected 0: it did not replace the old value itself"
stays "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH" "$V2" 10 "member after the recovery"

act "private graph: both nodes again with their usual settings"
back_to_usual || fail "a node is not back in the network"
stays "$PRIVATE_MEMBER_NODE" "$PRIVATE_GRAPH" "$V2" 10 "member with its usual settings"
echo ""
log "PASS: the new value takes the place of the old one, by itself in a public graph and through the explicit recovery in a private one."
