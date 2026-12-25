#!/usr/bin/env bash
#
# Test the full project invitation flow via CLI and API (simulating UI).
# Requires a running 3-node devnet.
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
TOKEN_FILE="$DEVNET_DIR/node1/auth.token"
TOKEN=$(tail -1 "$TOKEN_FILE" 2>/dev/null || echo "")
if [ -z "$TOKEN" ]; then
  echo "FATAL: No auth token found. Is devnet running?" >&2
  exit 1
fi

CLI="node $REPO_ROOT/packages/cli/dist/cli.js"

PORT1="${API_PORT_BASE:-9201}"
PORT2=$((PORT1 + 1))
PORT3=$((PORT1 + 2))
HOME1="$DEVNET_DIR/node1"
HOME2="$DEVNET_DIR/node2"
HOME3="$DEVNET_DIR/node3"
# Derive each node's primary agent address from its running daemon. Hard-
# coding Anvil-default wallets (the original `0xf39Fd6...` / `0x709979...`
# / `0x3C44Cd...`) breaks the moment devnet derives its wallets from a
# mnemonic that's not the Hardhat default. Discovering at runtime makes
# this script reusable against any devnet topology — same pattern as the
# RFC-38 scripts (e.g. `devnet-test-rfc38-revocation.sh:107-109`).

PASS=0
FAIL=0

pass() { PASS=$((PASS+1)); echo "  ✓ $1"; }
fail() { FAIL=$((FAIL+1)); echo "  ✗ $1" >&2; }
h()    { echo ""; echo "═══ $1 ═══"; }

api() {
  local port=$1; shift
  local method=$1; shift
  local path=$1; shift
  if [ "$method" = "GET" ]; then
    curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:${port}${path}" "$@" 2>/dev/null || echo '{"error":"request failed"}'
  else
    curl -sf -X "$method" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" "http://127.0.0.1:${port}${path}" "$@" 2>/dev/null || echo '{"error":"request failed"}'
  fi
}

cli_node() {
  local port=$1; shift
  local home="$DEVNET_DIR/node${port: -1}"
  DKG_HOME="$home" DKG_API_PORT=$port $CLI "$@" 2>&1
}

# Discover each node's primary agent address from its running daemon.
# Match the `/api/agent/identity` discovery pattern used by every
# RFC-38 devnet script (see header note above ADDR comment).
addr_of() {
  api "$1" GET /api/agent/identity | python3 -c "import sys, json; print(json.load(sys.stdin).get('agentAddress',''))"
}
ADDR1=$(addr_of "$PORT1")
ADDR2=$(addr_of "$PORT2")
ADDR3=$(addr_of "$PORT3")
if [ -z "$ADDR1" ] || [ -z "$ADDR2" ] || [ -z "$ADDR3" ]; then
  echo "FATAL: Could not derive agent addresses from /api/agent/identity (got: '$ADDR1' '$ADDR2' '$ADDR3'). Is devnet running?" >&2
  exit 1
fi
echo "Discovered agent addresses: Node1=$ADDR1  Node2=$ADDR2  Node3=$ADDR3"

# ──────────────────────────────────────────────────────────
h "PART 1: CLI Flow — Node 1 creates, Node 2 joins"
# ──────────────────────────────────────────────────────────

echo "1a. Node 1: Create curated project via CLI (bare slug auto-namespace)"
# Suffix the slug with a wall-clock stamp so re-runs against a long-lived
# devnet don't trip the "already exists" guard. Matches the convention
# used by every other devnet-test-rfc38-*.sh script.
SLUG="cli-test-project-$(date +%s)"
CREATE_OUT=$(cli_node $PORT1 context-graph create "$SLUG" --name "CLI Test Project" --access-policy 1)
echo "$CREATE_OUT"
CG_ID=$(echo "$CREATE_OUT" | grep "ID:" | head -1 | sed 's/.*ID:[ ]*//')
# Case-insensitive match — the CLI prints checksummed addresses
# (`0xAa…Bb…`) while `/api/agent/identity` returns lowercase. Strict
# `grep -q` would always miss.
if echo "$CG_ID" | grep -qi "$ADDR1/$SLUG"; then
  pass "Auto-namespaced CG ID: $CG_ID"
else
  fail "Expected $ADDR1/$SLUG, got: $CG_ID"
fi

echo ""
echo "1b. Node 1: List agents (should have creator auto-added)"
AGENTS_OUT=$(cli_node $PORT1 context-graph agents "$CG_ID")
echo "$AGENTS_OUT"
if echo "$AGENTS_OUT" | grep -q "Allowed agents" && echo "$AGENTS_OUT" | grep -qi "$ADDR1"; then
  pass "Creator is in allowlist"
else
  fail "Creator not in allowlist: $AGENTS_OUT"
fi

echo ""
echo "1c. Node 2: Request to join via CLI"
sleep 3
# `request-join` requires the curator's libp2p peer id (V10 invite
# format `<cgId>\n<peerId>` carries it). For this devnet test we
# query Node 1's status endpoint to discover its peer id.
PEER1=$(api $PORT1 GET /api/status | python3 -c "import sys, json; print(json.load(sys.stdin).get('peerId',''))")
if [ -z "$PEER1" ]; then
  fail "Could not discover Node 1's peer id from /api/status"
  exit 1
fi
JOIN_OUT=$(cli_node $PORT2 context-graph request-join "$CG_ID" "$PEER1")
echo "$JOIN_OUT"
if echo "$JOIN_OUT" | grep -qi "sent\|already"; then
  pass "Join request sent from Node 2"
else
  fail "Join request failed: $JOIN_OUT"
fi

echo ""
echo "1d. Node 1: List join requests (poll up to 10s)"
GOT_REQUEST=0
for i in $(seq 1 5); do
  sleep 2
  REQUESTS_OUT=$(cli_node $PORT1 context-graph join-requests "$CG_ID")
  if echo "$REQUESTS_OUT" | grep -qi "$ADDR2"; then
    GOT_REQUEST=1
    break
  fi
done
echo "$REQUESTS_OUT"
if [ "$GOT_REQUEST" -eq 1 ]; then
  pass "Node 2's join request visible to curator"
else
  fail "Join request not found after 10s: $REQUESTS_OUT"
fi

echo ""
echo "1e. Node 1: Approve Node 2's join request"
APPROVE_OUT=$(cli_node $PORT1 context-graph approve-join "$CG_ID" --agent "$ADDR2")
echo "$APPROVE_OUT"
if echo "$APPROVE_OUT" | grep -qi "approved"; then
  pass "Join request approved"
else
  fail "Approve failed: $APPROVE_OUT"
fi

echo ""
echo "1f. Node 1: List agents after approval"
AGENTS_AFTER=$(cli_node $PORT1 context-graph agents "$CG_ID")
echo "$AGENTS_AFTER"
if echo "$AGENTS_AFTER" | grep -qi "$ADDR2"; then
  pass "Node 2 now in allowlist"
else
  fail "Node 2 not in allowlist after approval"
fi

echo ""
echo "1f2. Node 2, a member, can't approve Node 3 in Node 1's project"
# A member's node takes writes for the project only once it holds a synced
# copy, so the curator shares something first. Before that the node answers
# "not locally synced", which says nothing about who may approve.
CLI_ENC=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$CG_ID', safe=''))")
SHARE_API=$(api $PORT1 POST /api/knowledge-assets -d "{\"contextGraphId\":\"$CG_ID\",\"name\":\"for-members\",\"finalize\":true,\"alsoShareSwm\":true,\"quads\":[{\"subject\":\"urn:$SLUG\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"For members\\\"\",\"graph\":\"\"}]}")
if ! echo "$SHARE_API" | grep -q '"swmShared":true'; then fail "Curator could not share: $SHARE_API"; fi
JOIN3_OUT=$(cli_node $PORT3 context-graph request-join "$CG_ID" "$PEER1" || true)
members() {
  api $PORT1 GET "/api/context-graph/$CLI_ENC/participants" |
    python3 -c "import sys,json; print(' '.join(sorted(a.lower() for a in json.load(sys.stdin).get('allowedAgents',[]))))"
}
node3_pending() {
  local requests
  requests=$(cli_node $PORT1 context-graph join-requests "$CG_ID" || true)
  echo "$requests" | grep -qi "\[pending\] $ADDR3"
}
for i in $(seq 1 20); do ! node3_pending || break; sleep 1; done
if node3_pending; then
  pass "Node 3's join request is pending at the curator"
else
  fail "Node 3's join request never reached the curator: $JOIN3_OUT"
fi
MEMBERS_BEFORE=$(members)
for i in $(seq 1 30); do
  NON_CURATOR=$(cli_node $PORT2 context-graph approve-join "$CG_ID" --agent "$ADDR3" || true)
  if ! echo "$NON_CURATOR" | grep -q "not locally synced\|not writable yet"; then break; fi
  sleep 2
done
echo "$NON_CURATOR"
if echo "$NON_CURATOR" | grep -q "Only the context graph curator can manage join requests"; then
  pass "Node 2's approval is refused: only the curator can approve"
else
  fail "Node 2's approval was not refused as a non-curator's, last answer: $NON_CURATOR"
fi
MEMBERS_AFTER=$(members)
if echo "$MEMBERS_AFTER" | grep -qi "$ADDR2" && [ "$MEMBERS_AFTER" = "$MEMBERS_BEFORE" ] && node3_pending; then
  pass "The member list is unchanged and Node 3's request still pending"
else
  fail "Node 2's refused approval changed something: members before: $MEMBERS_BEFORE, after: $MEMBERS_AFTER"
fi

echo ""
echo "1g. Node 1: Add Node 3 directly (pre-invite)"
ADD_OUT=$(cli_node $PORT1 context-graph add-agent "$CG_ID" --agent "$ADDR3")
echo "$ADD_OUT"
if echo "$ADD_OUT" | grep -q "Agent added to allowlist"; then
  pass "Node 3 added to allowlist"
else
  fail "Add agent failed: $ADD_OUT"
fi

echo ""
echo "1h. Node 1: Verify all 3 agents in allowlist"
AGENTS_FINAL=$(cli_node $PORT1 context-graph agents "$CG_ID")
echo "$AGENTS_FINAL"
HAS1=$(echo "$AGENTS_FINAL" | grep -ci "$ADDR1" || true)
HAS2=$(echo "$AGENTS_FINAL" | grep -ci "$ADDR2" || true)
HAS3=$(echo "$AGENTS_FINAL" | grep -ci "$ADDR3" || true)
if [ "$HAS1" -ge 1 ] && [ "$HAS2" -ge 1 ] && [ "$HAS3" -ge 1 ]; then
  pass "All 3 agents in allowlist"
else
  fail "Missing agents: addr1=$HAS1 addr2=$HAS2 addr3=$HAS3"
fi

echo ""
echo "1i. Node 1: Remove Node 3"
REMOVE_OUT=$(cli_node $PORT1 context-graph remove-agent "$CG_ID" --agent "$ADDR3")
echo "$REMOVE_OUT"
if echo "$REMOVE_OUT" | grep -q "Agent removed from allowlist"; then
  pass "Node 3 removed from allowlist"
else
  fail "Remove failed: $REMOVE_OUT"
fi

echo ""
echo "1j. Verify Node 3 removed"
AGENTS_POST_REMOVE=$(cli_node $PORT1 context-graph agents "$CG_ID")
echo "$AGENTS_POST_REMOVE"
if echo "$AGENTS_POST_REMOVE" | grep -qi "$ADDR3"; then
  fail "Node 3 still in allowlist after removal"
elif echo "$AGENTS_POST_REMOVE" | grep -qi "$ADDR2"; then
  pass "Node 3 no longer in allowlist, Node 2 still is"
else
  fail "The allowlist can't be read after the removal: $AGENTS_POST_REMOVE"
fi

# ──────────────────────────────────────────────────────────
h "PART 2: API Flow (simulating UI) — Node 1 creates, Node 3 joins"
# ──────────────────────────────────────────────────────────

UI_SLUG="ui-test-project-$(date +%s)"
UI_CG_ID="$ADDR1/$UI_SLUG"

echo "2a. Node 1: Create curated project via API (like UI would)"
CREATE_API=$(api $PORT1 POST "/api/context-graph/create" -d "{\"id\":\"$UI_CG_ID\",\"name\":\"UI Test Project\",\"accessPolicy\":1,\"allowedAgents\":[\"$ADDR1\"]}")
echo "$CREATE_API" | python3 -m json.tool 2>/dev/null || echo "$CREATE_API"
if echo "$CREATE_API" | grep -q "$UI_SLUG"; then
  pass "API: Project created with clean slug (no timestamp suffix)"
else
  fail "API: Project creation failed: $CREATE_API"
fi

echo ""
echo "2b. Node 3: Send join request via API (sign on N3 + forward to N1)"
sleep 3
# PR #448 split sign-only from forward to avoid double-emit. UI/CLI chain
# `/sign-join` → `/request-join`; replicate the same two-step call here.
UI_ENC_ID=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$UI_CG_ID', safe=''))")
SIGN_API=$(api $PORT3 POST "/api/context-graph/$UI_ENC_ID/sign-join" -d '{}')
DELEGATION=$(echo "$SIGN_API" | python3 -c "import sys,json; print(json.dumps(json.load(sys.stdin).get('delegation',{})))")
if [ -z "$DELEGATION" ] || [ "$DELEGATION" = "{}" ]; then
  fail "API: sign-join did not return a delegation: $SIGN_API"
  JOIN_API="$SIGN_API"
else
  # Forward over P2P with N1's peer id so the curator can authenticate the round-trip.
  JOIN_API=$(api $PORT3 POST "/api/context-graph/$UI_ENC_ID/request-join" \
    -d "{\"delegation\":$DELEGATION,\"curatorPeerId\":\"$PEER1\"}")
fi
echo "$JOIN_API" | python3 -m json.tool 2>/dev/null || echo "$JOIN_API"
if echo "$JOIN_API" | grep -q '"ok"'; then
  pass "API: Join request sent from Node 3"
else
  fail "API: Join request failed: $JOIN_API"
fi

echo ""
echo "2c. Node 1: List join requests via API (poll up to 15s for gossip)"
ENC_ID=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$UI_CG_ID', safe=''))")
GOT_API_REQUEST=0
for i in $(seq 1 5); do
  sleep 3
  REQUESTS_API=$(api $PORT1 GET "/api/context-graph/$ENC_ID/join-requests")
  if echo "$REQUESTS_API" | grep -qi "$ADDR3"; then
    GOT_API_REQUEST=1
    break
  fi
done
echo "$REQUESTS_API" | python3 -m json.tool 2>/dev/null || echo "$REQUESTS_API"
if [ "$GOT_API_REQUEST" -eq 1 ]; then
  pass "API: Join request from Node 3 visible"
else
  fail "API: No join request found: $REQUESTS_API"
fi

echo ""
echo "2d. Node 1: Approve Node 3 via API"
APPROVE_API=$(api $PORT1 POST "/api/context-graph/$ENC_ID/approve-join" -d "{\"agentAddress\":\"$ADDR3\"}")
echo "$APPROVE_API" | python3 -m json.tool 2>/dev/null || echo "$APPROVE_API"
if echo "$APPROVE_API" | grep -qi "approved"; then
  pass "API: Node 3 approved"
else
  fail "API: Approve failed: $APPROVE_API"
fi

echo ""
echo "2e. Node 1: List participants via API"
PARTS_API=$(api $PORT1 GET "/api/context-graph/$ENC_ID/participants")
echo "$PARTS_API" | python3 -m json.tool 2>/dev/null || echo "$PARTS_API"
if echo "$PARTS_API" | grep -qi "$ADDR3"; then
  pass "API: Node 3 in participants list"
else
  fail "API: Node 3 not in participants"
fi

# ──────────────────────────────────────────────────────────
h "PART 3: Cross-check — CLI reads API project, API reads CLI project"
# ──────────────────────────────────────────────────────────

echo "3a. CLI: List agents on the API-created project"
CLI_READ_API=$(cli_node $PORT1 context-graph agents "$UI_CG_ID")
echo "$CLI_READ_API"
if echo "$CLI_READ_API" | grep -qi "$ADDR3"; then
  pass "CLI can read API-created project's agents"
else
  fail "CLI cannot see API-created project agents"
fi

echo ""
echo "3b. API: List participants on the CLI-created project"
API_READ_CLI=$(api $PORT1 GET "/api/context-graph/$CLI_ENC/participants")
echo "$API_READ_CLI" | python3 -m json.tool 2>/dev/null || echo "$API_READ_CLI"
if echo "$API_READ_CLI" | grep -qi "$ADDR2"; then
  pass "API can read CLI-created project's agents"
else
  fail "API cannot see CLI-created project agents"
fi

echo ""
echo "3c. Both projects visible in context-graph list"
LIST_OUT=$(cli_node $PORT1 context-graph list)
CLI_PROJ=$(echo "$LIST_OUT" | grep -c "$SLUG" || true)
UI_PROJ=$(echo "$LIST_OUT" | grep -c "$UI_SLUG" || true)
if [ "$CLI_PROJ" -ge 1 ] && [ "$UI_PROJ" -ge 1 ]; then
  pass "Both projects visible in list"
else
  fail "Missing projects in list: cli=$CLI_PROJ ui=$UI_PROJ"
fi

# ──────────────────────────────────────────────────────────
h "PART 4: Edge cases"
# ──────────────────────────────────────────────────────────

echo "4a. Duplicate create should fail (409)"
DUP_OUT=$(cli_node $PORT1 context-graph create "$SLUG" --name "Duplicate" --access-policy 1 2>&1 || true)
echo "$DUP_OUT"
if echo "$DUP_OUT" | grep -qi "already exists\|409\|conflict"; then
  pass "Duplicate create rejected"
else
  fail "Duplicate create did not fail: $DUP_OUT"
fi

echo ""
echo "4b. Deprecated invite command shows warning"
INVITE_OUT=$(cli_node $PORT1 context-graph invite "$CG_ID" --peer "12D3KooWFake" 2>&1 || true)
echo "$INVITE_OUT"
if echo "$INVITE_OUT" | grep -qi "deprecated"; then
  pass "Deprecated invite shows warning"
else
  fail "No deprecation warning shown"
fi

# ──────────────────────────────────────────────────────────
h "RESULTS"
# ──────────────────────────────────────────────────────────

TOTAL=$((PASS+FAIL))
echo ""
echo "  Passed:   $PASS / $TOTAL"
echo "  Failed:   $FAIL"
echo ""
if [ "$FAIL" -gt 0 ]; then
  echo "SOME TESTS FAILED"
  exit 1
else
  echo "ALL TESTS PASSED"
fi
