#!/usr/bin/env bash
# Live-devnet regression for #1579. A cooling-down reliable message is seeded
# into node1's durable outbox, node2 is restarted/reconnected, and the row must
# remain untouched until its scheduled next_attempt_at. On the buggy build the
# connection:open hook immediately sends/removes (or advances) the row.
#
# Whatever happens, node2 is running again and every other node is connected to
# it when this ends: the next test counts on a whole network.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
DB="$DEVNET_DIR/node1/node-ui.db"
MESSAGE_ID="devnet-issue-1579-$(date +%s)"

restarted=0

fail() { echo "[#1579] FAIL: $*" >&2; exit 1; }
# better-sqlite3 is a dependency of packages/cli, not of the repository root:
# what opens the node's database runs there. The seeding step below imports
# built packages by path and runs from the repository root.
sqlite() { ( cd "$ROOT/packages/cli" && node --input-type=module ); }
cleanup() {
  DB="$DB" MESSAGE_ID="$MESSAGE_ID" sqlite <<'NODE' >/dev/null 2>&1 || true
import Database from 'better-sqlite3';
const db = new Database(process.env.DB);
db.prepare('DELETE FROM protocol_outbox WHERE message_id = ?').run(process.env.MESSAGE_ID);
db.close();
NODE
  [[ "$restarted" == 1 ]] || return 0
  node_up 2 || "$ROOT/scripts/devnet.sh" restart-node 2 >/dev/null 2>&1 || true
  rejoin_node 2 || { echo "[#1579] FAIL: node2 is not back in the network" >&2; exit 1; }
}
trap cleanup EXIT
cd "$ROOT"

[[ -f "$DB" ]] || fail "node1 database missing; start a devnet first"
. "$ROOT/scripts/devnet-lib.sh"

status2="$(body_of "$(api 2 GET /api/status)")"
peer2="$(field "$status2" peerId)"
[[ -n "$peer2" ]] || fail "node2 peerId unavailable"

DB="$DB" PEER="$peer2" MESSAGE_ID="$MESSAGE_ID" node --input-type=module <<'NODE'
import { dirname } from 'node:path';
import {
  encodeReliableEnvelope,
  PROTOCOL_MESSAGE,
  RELIABLE_ENVELOPE_VERSION,
} from './packages/core/dist/index.js';
import {
  DashboardDB,
  SqliteProtocolOutboxStore,
} from './packages/node-ui/dist/index.js';
const now = Date.now();
const payload = encodeReliableEnvelope({
  messageId: process.env.MESSAGE_ID,
  version: RELIABLE_ENVELOPE_VERSION,
  tsMs: now,
  payload: new TextEncoder().encode('{"type":"chat","text":"#1579 probe"}'),
});
const dashboard = new DashboardDB({ dataDir: dirname(process.env.DB) });
const store = new SqliteProtocolOutboxStore(dashboard, {
  backoffFor: () => 60 * 60 * 1000,
});
store.enqueue(
  process.env.PEER,
  PROTOCOL_MESSAGE,
  process.env.MESSAGE_ID,
  payload,
  'devnet probe',
  now,
);
dashboard.close();
NODE

row() { # -> "missing" or {"attempts":…,"next_attempt_at":…}
  DB="$DB" MESSAGE_ID="$MESSAGE_ID" sqlite <<'NODE'
import Database from 'better-sqlite3';
const db = new Database(process.env.DB, { readonly: true });
const row = db.prepare('SELECT attempts, next_attempt_at FROM protocol_outbox WHERE message_id = ?').get(process.env.MESSAGE_ID);
process.stdout.write(row ? JSON.stringify(row) : 'missing');
db.close();
NODE
}
seeded="$(row)"
[[ "$(field "$seeded" attempts)" == 1 ]] || fail "the row was not seeded with one attempt: $seeded"

restarted=1
stopped_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
"$ROOT/scripts/devnet.sh" restart-node 2 >/dev/null
rejoin_node 2 || fail "node2 did not come back into the network"
for _ in $(seq 1 60); do
  opened_ms="$(connection_opened_at 1 "$peer2")"
  [[ -n "$opened_ms" && "$opened_ms" -gt "$stopped_ms" ]] && break
  sleep 1
done
[[ -n "$opened_ms" && "$opened_ms" -gt "$stopped_ms" ]] || fail "node1 has no new connection to node2 (opened: ${opened_ms:-none}, restart: $stopped_ms)"

# The connection is open now, so the hook has fired. The row has to stay as it
# was seeded for the whole time a send would need.
for _ in $(seq 1 15); do
  now="$(row)"
  [[ "$now" != missing ]] || fail "cooling row was drained on connection-open"
  [[ "$now" == "$seeded" ]] || fail "connection-open changed the row from $seeded to $now"
  sleep 1
done
echo "[#1579] PASS: reconnect preserved the cooling-down outbox row"
