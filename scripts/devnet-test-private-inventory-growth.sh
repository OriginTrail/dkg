#!/usr/bin/env bash
#
# private-inventory-growth — an author's share inventory in a registered
# private context graph only grows: its assets never leave it. Once the
# inventory would pass the flat head's size, the node moves it to pages. Shares
# must keep working, at about the same cost, across a restart, and a rollback
# to a release that cannot read pages must be refused.
#
# Against a running devnet, on one node (PRIVATE_INVENTORY_NODE, default 2):
#
#   1. restarts the node with DKG_RFC64_PAGED_INVENTORY_FROM_BYTES set to
#      PRIVATE_INVENTORY_FROM_BYTES (default 4096), so a few shares cross it;
#   2. creates and registers a private context graph that only the node's own
#      agent reads;
#   3. shares PRIVATE_INVENTORY_SHARES assets (default 30) into it, one at a
#      time, and expects every share to succeed, the node's inventory
#      database to hold one more paged inventory than before, and that
#      inventory to hold every shared asset;
#   4. restarts the node, shares PRIVATE_INVENTORY_AFTER_RESTART more assets
#      (default 5), and expects the inventory to hold every asset shared before
#      and after the restart;
#   5. runs the read-only rollback check on the node's home: a target older
#      than inventory schema v7 must be refused, schema v7 must not.
#
# A share can answer before its inventory handoff is done (catalogHandoff
# pending). The suite then follows the named recovery job and fails when the
# job fails or is still unfinished after PRIVATE_INVENTORY_HANDOFF_TIMEOUT
# seconds (default 300; the queue's first retry runs about a minute after the
# failure).
#
# The inventory check reads the node's inventory database read-only. The
# context graph's paged inventory must have a valid signed head that belongs to
# the node's agent and counts exactly the assets shared so far, every stored
# row must be reachable from that signed root, and every shared asset must have
# its row, under the share operation its share answered.
#
# It prints the time of every share, so a run can be compared with an earlier
# one. It always restarts the node with its normal settings at the end. The
# context graph stays, like any other test context graph.
#
# Exit codes (a run that exercised nothing never looks like a pass):
#   0 = PASS, 3 = SKIP (a precondition was unmet), other non-zero = FAIL.
#
# Env knobs: DEVNET_DIR, API_PORT_BASE, PRIVATE_INVENTORY_NODE,
#   PRIVATE_INVENTORY_FROM_BYTES, PRIVATE_INVENTORY_SHARES,
#   PRIVATE_INVENTORY_AFTER_RESTART, PRIVATE_INVENTORY_HANDOFF_TIMEOUT.
#
# Run standalone, against a running devnet: scripts/devnet-test-private-inventory-growth.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
TARGET="${PRIVATE_INVENTORY_NODE:-2}"
FROM_BYTES="${PRIVATE_INVENTORY_FROM_BYTES:-4096}"
SHARES="${PRIVATE_INVENTORY_SHARES:-30}"
AFTER_RESTART="${PRIVATE_INVENTORY_AFTER_RESTART:-5}"
HANDOFF_TIMEOUT="${PRIVATE_INVENTORY_HANDOFF_TIMEOUT:-300}"
THRESHOLD_ENV="DKG_RFC64_PAGED_INVENTORY_FROM_BYTES"
RUN_ID="$(date +%s)"
CG_ID="private-inventory-growth-${RUN_ID}"
SKIP_EXIT=3

say()  { echo "[private-inventory] $*"; }
skip() { echo "[private-inventory] SKIP: $*"; exit "$SKIP_EXIT"; }
fail() { echo "[private-inventory] FAIL: $*" >&2; exit 1; }

[ -d "$DEVNET_DIR" ] || skip "no devnet at $DEVNET_DIR (start one first: ./scripts/devnet.sh start 6)"
command -v curl >/dev/null 2>&1 || skip "curl not available"
cd "$REPO_ROOT"
INVENTORY_MODULES="$REPO_ROOT/packages/agent/dist/rfc64/inventory-v1"
for module in rollback paged-inventory paged-inventory-head; do
  [ -f "$INVENTORY_MODULES/$module.js" ] || skip "the agent package is not built"
done
# shellcheck source=devnet-lib.sh
. "$REPO_ROOT/scripts/devnet-lib.sh" || skip "cannot source scripts/devnet-lib.sh"
[ -d "$DEVNET_DIR/node${TARGET}" ] || skip "no node${TARGET} in $DEVNET_DIR"
node_up "$TARGET" || skip "node${TARGET} API not responding on $(node_port "$TARGET")"

NODE_HOME="$DEVNET_DIR/node${TARGET}"
INVENTORY_DB="$NODE_HOME/rfc64-sync/inventory-v1.sqlite3"
SQLITE=(node --experimental-sqlite --no-warnings=ExperimentalWarning)

# paged_inventories: how many inventories on the node are paged ("0" before the schema has the table).
paged_inventories() {
  [ -f "$INVENTORY_DB" ] || { echo 0; return; }
  "${SQLITE[@]}" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    try {
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?").get("table", "rfc64_swm_paged_heads");
      process.stdout.write(table ? String(db.prepare("SELECT COUNT(*) AS n FROM rfc64_swm_paged_heads").get().n) : "0");
    } finally { db.close(); }
  ' "$INVENTORY_DB"
}

# started_at: when the daemon answering on the node's port started (empty when none answers).
started_at() { field "$(body_of "$(api "$TARGET" GET /api/info)")" startedAt; }

# restart_node [threshold]: restart the node, with the threshold set or with the
# variable unset, and wait until a new daemon is ready. Fails when the restart
# command fails or no new daemon answers: the daemon that answered before the
# restart never counts as the restarted one.
restart_node() {
  local before now attempt
  before="$(started_at || true)"
  if [ -n "${1:-}" ]; then
    env "$THRESHOLD_ENV=$1" "$REPO_ROOT/scripts/devnet.sh" restart-node "$TARGET" >/dev/null 2>&1 || return 1
  else
    env -u "$THRESHOLD_ENV" "$REPO_ROOT/scripts/devnet.sh" restart-node "$TARGET" >/dev/null 2>&1 || return 1
  fi
  for attempt in $(seq 1 90); do
    now="$(started_at || true)"
    [ -n "$now" ] && [ "$now" != "$before" ] && node_up "$TARGET" && return 0
    sleep 2
  done
  return 1
}

lowered=0
cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  if [ "$lowered" = 1 ]; then
    say "restarting node${TARGET} with its normal settings"
    restart_node || { echo "[private-inventory] FAIL: node${TARGET} did not come back" >&2; status=1; }
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

HANDOFFS=0
HANDOFF_SECONDS=0
# follow_handoff <n> <status path>: wait until a pending inventory handoff's recovery job succeeds.
follow_handoff() {
  local n="$1" path="$2" started="$SECONDS" status code state
  HANDOFFS=$((HANDOFFS + 1))
  say "asset $n: inventory handoff pending, following $path"
  while :; do
    status="$(api "$TARGET" GET "$path")"
    code="$(code_of "$status")"; state="$(field "$(body_of "$status")" state)"
    case "$code $state" in
      "200 succeeded") break ;;
      "200 failed") status="$(body_of "$status")"; fail "asset $n: the inventory handoff failed: ${status:0:400}" ;;
    esac
    [ $((SECONDS - started)) -lt "$HANDOFF_TIMEOUT" ] \
      || fail "asset $n: the inventory handoff was unfinished after ${HANDOFF_TIMEOUT}s (its job answered ${code} ${state:-without a state})"
    sleep 2
  done
  HANDOFF_SECONDS=$((HANDOFF_SECONDS + SECONDS - started))
  say "asset $n: inventory handoff done after $((SECONDS - started))s"
}

SHARE_TIMES=()
SHARED=()
# share <n>: create, write and share one asset; records the share's time in ms
# and the asset with its share operation. A pending inventory handoff is
# followed until its recovery job succeeds.
share() {
  local n="$1" name="growth-${RUN_ID}-$1" created written tmp result code seconds answer handoff operation
  created="$(api "$TARGET" POST /api/knowledge-assets "{\"contextGraphId\":\"$CG_ID\",\"name\":\"$name\"}")"
  case "$(code_of "$created")" in 200|201) ;; *) fail "asset $n: create answered $(code_of "$created"): $(body_of "$created" | head -c 300)" ;; esac
  written="$(api "$TARGET" POST "/api/knowledge-assets/$name/wm/write" "{\"contextGraphId\":\"$CG_ID\",\"quads\":[
    {\"subject\":\"urn:private-inventory:${RUN_ID}:$n\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"Private inventory asset $n\\\"\",\"graph\":\"\"},
    {\"subject\":\"urn:private-inventory:${RUN_ID}:$n\",\"predicate\":\"http://www.w3.org/1999/02/22-rdf-syntax-ns#type\",\"object\":\"http://schema.org/Thing\",\"graph\":\"\"}]}")"
  case "$(code_of "$written")" in 200|201) ;; *) fail "asset $n: write answered $(code_of "$written"): $(body_of "$written" | head -c 300)" ;; esac
  tmp="$(mktemp "${TMPDIR:-/tmp}/private-inventory-XXXXXX")"
  result="$(curl -sS --max-time 300 --connect-timeout 5 -o "$tmp" -w '%{http_code} %{time_total}' -X POST \
    -H "Authorization: Bearer $(node_token "$TARGET")" -H 'Content-Type: application/json' \
    --data "{\"contextGraphId\":\"$CG_ID\"}" \
    "http://127.0.0.1:$(node_port "$TARGET")/api/knowledge-assets/$name/swm/share" 2>/dev/null || echo "000 0")"
  code="${result%% *}"; seconds="${result#* }"
  answer="$(cat "$tmp")"; rm -f "$tmp"
  if [ "$code" != 200 ] || [ "$(field "$answer" promotedCount)" = "" ] || [ "$(field "$answer" promotedCount)" = 0 ]; then
    fail "asset $n: share answered $code: ${answer:0:400}"
  fi
  SHARE_TIMES+=("$(awk -v s="$seconds" 'BEGIN { printf "%d", s * 1000 }')")
  handoff="$(field "$answer" catalogHandoff)"
  if [ -n "$handoff" ]; then
    [ "$(field "$handoff" state)" = pending ] && [ -n "$(field "$handoff" recoveryStatusUrl)" ] \
      || fail "asset $n: share answered a handoff without a recovery job to follow: ${handoff:0:400}"
    follow_handoff "$n" "$(field "$handoff" recoveryStatusUrl)"
  fi
  operation="$(field "$answer" shareOperationId)"
  SHARED+=("$name ${operation:--}")
}

# summary <label> <first index>: share times from that index on.
summary() {
  local label="$1" from="$2"
  printf '%s\n' "${SHARE_TIMES[@]:$from}" | sort -n | awk -v label="$label" '
    { t[NR] = $1 } END { if (NR) printf "[private-inventory] %s: %d shares, p50 %d ms, max %d ms\n", label, NR, t[int((NR + 1) / 2)], t[NR] }'
}

# inventory_check: read-only. The context graph's paged inventory belongs to the
# node's agent, its stored head passes the node's own head check and counts
# exactly the assets shared so far, every stored row is reachable from the
# signed root, and every shared asset has its row under the share operation its
# share answered.
inventory_check() {
  local verdict
  verdict="$(SHARED_ROWS="$(printf '%s\n' "${SHARED[@]}")" EXPECTED="${#SHARED[@]}" DB="$INVENTORY_DB" CG="$CG_ID" \
    AGENT="$agent" MODULES="$INVENTORY_MODULES" "${SQLITE[@]}" --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const { decodeStoredPagedInventoryHead } = await import(`${process.env.MODULES}/paged-inventory-head.js`);
    const { PagedInventoryIndex } = await import(`${process.env.MODULES}/paged-inventory.js`);
    const expected = Number(process.env.EXPECTED);
    const shared = process.env.SHARED_ROWS.split("\n").filter(Boolean).map(line => line.split(" "));
    const fields = row => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
    const db = new DatabaseSync(process.env.DB, { readOnly: true });
    try {
      const heads = db.prepare("SELECT namespace, head_json FROM rfc64_swm_paged_heads").all()
        .filter(record => JSON.parse(record.head_json).payload?.scope?.contextGraphId === process.env.CG);
      if (heads.length !== 1) throw new Error(`${heads.length} paged inventories name the context graph, expected one`);
      const [{ namespace, head_json: text }] = heads;
      const author = JSON.parse(text).payload.scope.authorAddress;
      if (author !== process.env.AGENT.toLowerCase()) throw new Error(`the paged inventory belongs to ${author}, not to the node agent`);
      // The check the node runs on every read of a stored head: its scope digest, its author and signature.
      const head = decodeStoredPagedInventoryHead(text, { namespace, issuer: author });
      const root = head.payload.root;
      if ((root?.count ?? 0) !== expected) throw new Error(`the signed head counts ${root?.count ?? 0} rows, expected ${expected}`);
      const index = new PagedInventoryIndex(db, namespace);
      const rows = new Map();
      for (const { body } of db.prepare("SELECT body FROM rfc64_swm_paged_nodes WHERE namespace = ? AND length(id) = 64").all(namespace)) {
        const [stored] = JSON.parse(Buffer.from(body).toString("utf8"));
        const row = index.get(root, stored.kaUal);
        if (!row || fields(row) !== fields(stored)) throw new Error(`the stored row of ${stored.assertionCoordinate} is not in the signed inventory`);
        rows.set(row.assertionCoordinate, row);
      }
      if (rows.size !== expected) throw new Error(`${rows.size} stored rows are in the signed inventory, expected ${expected}`);
      for (const [name, operation] of shared) {
        const row = rows.get(name);
        if (!row) throw new Error(`the signed inventory has no row for ${name}`);
        if (operation !== "-" && row.shareOperationId !== operation) {
          throw new Error(`${name}: its row names share operation ${row.shareOperationId}, its share answered ${operation}`);
        }
      }
      const named = shared.filter(([, operation]) => operation !== "-").length;
      console.log(`the signed inventory holds all ${rows.size} shared assets, ${named} matched by share operation (head version ${head.payload.version})`);
    } catch (error) {
      console.error(`[private-inventory] ${error.message}`);
      process.exitCode = 1;
    } finally {
      db.close();
    }
  ')" || fail "the paged inventory does not hold the shared assets"
  say "$verdict"
}

say "node${TARGET}: restarting with ${THRESHOLD_ENV}=${FROM_BYTES}"
lowered=1
restart_node "$FROM_BYTES" || fail "node${TARGET} did not come up with the lowered threshold"
before="$(paged_inventories)"

identity="$(api "$TARGET" GET /api/agent/identity)"
agent="$(field "$(body_of "$identity")" agentAddress)"
[ -n "$agent" ] || fail "node${TARGET} reported no agent address: $(body_of "$identity" | head -c 300)"
body="$(CG="$CG_ID" AGENT="$agent" node -e '
  process.stdout.write(JSON.stringify({
    id: process.env.CG, name: "Private inventory growth", accessPolicy: 1, publishPolicy: 1,
    allowedAgents: [process.env.AGENT], participantAgents: [], register: true,
  }));
')"
created="$(api "$TARGET" POST /api/context-graph/create "$body")"
on_chain_id="$(field "$(body_of "$created")" onChainId)"
[ -n "$on_chain_id" ] && [ "$on_chain_id" != null ] || fail "could not create and register ${CG_ID}: $(body_of "$created" | head -c 300)"
say "registered private context graph ${CG_ID} (on-chain id ${on_chain_id})"

say "step 1: sharing ${SHARES} assets"
for n in $(seq 1 "$SHARES"); do share "$n"; done
summary "before the restart" 0
after="$(paged_inventories)"
[ "$after" -gt "$before" ] || fail "no inventory was moved to pages (paged inventories: ${before} before, ${after} after)"
say "the node moved the inventory to pages (paged inventories: ${before} before, ${after} after)"
inventory_check

say "step 2: restarting node${TARGET} and sharing ${AFTER_RESTART} more"
restart_node "$FROM_BYTES" || fail "node${TARGET} did not come back after the restart"
for n in $(seq $((SHARES + 1)) $((SHARES + AFTER_RESTART))); do share "$n"; done
summary "after the restart" "$SHARES"
[ "$(paged_inventories)" = "$after" ] || fail "the paged inventories changed across the restart"
inventory_check
if [ "$HANDOFFS" = 0 ]; then
  say "no share answered with a pending inventory handoff"
else
  say "${HANDOFFS} shares answered with a pending inventory handoff; every one finished (${HANDOFF_SECONDS}s of waiting)"
fi

say "step 3: the read-only rollback check"
HOME_DIR="$NODE_HOME" MODULE="$INVENTORY_MODULES/rollback.js" node --no-warnings=ExperimentalWarning --input-type=module -e '
  const { planRfc64InventoryRollbackV1 } = await import(process.env.MODULE);
  let refused = null;
  try { planRfc64InventoryRollbackV1(process.env.HOME_DIR, 6); } catch (error) { refused = error; }
  if (!refused || !/paged private inventory/.test(String(refused.message))) {
    console.error(`a rollback to schema v6 was not refused for the paged inventory: ${refused?.message ?? "planned"}`);
    process.exit(1);
  }
  const current = planRfc64InventoryRollbackV1(process.env.HOME_DIR, 7);
  if (current.action !== "none") {
    console.error(`a rollback to schema v7 planned "${current.action}"`);
    process.exit(1);
  }
' || fail "the rollback check did not answer as expected"
say "a rollback to a release without pages is refused; one to schema v7 is not"

say "PASS"
