#!/usr/bin/env bash
#
# Probe: several RPC endpoints, and what a node does when they die.
#
# An extra edge node 7 gets three endpoints, in this order:
#   1. a port where nothing listens (dead from the start);
#   2. a small proxy in front of the devnet's chain, which remembers the
#      transactions sent through it;
#   3. the devnet's chain itself.
# It has to
#   - start with the dead endpoint first in the list, and publish an asset, for
#     which it uses the proxy, the first endpoint that works;
#   - publish another asset after the proxy is stopped while the node runs,
#     with one attempt, and report both dead endpoints as dead.
#
# An edge, because it writes to the chain as a Core does but leaves no staked
# identity behind. The node and the proxy are always removed at the end: the
# suites after this one expect the devnet's usual nodes.
# scripts/devnet-test-issue-1561-rpc-throttle-retry.sh covers endpoints that
# answer 429.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
export HARDHAT_PORT="${HARDHAT_PORT:-8545}"
export API_PORT_BASE="${API_PORT_BASE:-9201}"
. "$REPO_ROOT/scripts/devnet-lib.sh"

NEW_NODE=7
NODE_DIR="$DEVNET_DIR/node${NEW_NODE}"
PROXY_PORT="${RPC_PROBE_PROXY_PORT:-18684}"
DEAD_PORT="${RPC_PROBE_DEAD_PORT:-18685}"
PROBE_LOG_DIR="$DEVNET_DIR/probe-logs"
mkdir -p "$PROBE_LOG_DIR"

PASS=0
FAIL=0
ADDED=0
PROXY_PID=""
ok()   { PASS=$((PASS+1)); echo "  PASS: $*"; }
summary() { echo ""; echo "=== Probe summary: PASS=$PASS FAIL=$FAIL ==="; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL: $*"; summary; exit 1; }
listens() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
PUBLISH_LOG="$PROBE_LOG_DIR/multi-rpc-publish.log"
publish() { node "$REPO_ROOT/scripts/lib/devnet-publish-one.mjs" "$NEW_NODE" "$@" 2>&1 | tee "$PUBLISH_LOG" | sed 's/^/  /'; return "${PIPESTATUS[0]}"; }

cleanup_probe() {
  local rc=$?
  trap - EXIT
  [ -z "$PROXY_PID" ] || kill "$PROXY_PID" 2>/dev/null
  if [ "$ADDED" -eq 1 ]; then
    # stop-node finds every process of the node; the pid file names only one.
    "$REPO_ROOT/scripts/devnet.sh" stop-node "$NEW_NODE" > "$PROBE_LOG_DIR/multi-rpc-stop.log" 2>&1
    cp "$NODE_DIR/daemon.log" "$PROBE_LOG_DIR/multi-rpc-node${NEW_NODE}.log" 2>/dev/null
    if listens "$(node_port "$NEW_NODE")"; then
      echo "  FAIL: node $NEW_NODE still answers after stop-node (see $PROBE_LOG_DIR/multi-rpc-stop.log)"
      rc=1
    else
      rm -rf "$NODE_DIR"
      echo "  node $NEW_NODE stopped and removed"
    fi
  fi
  exit "$rc"
}
trap cleanup_probe EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "=== Probe: multi-RPC failover ==="
[ ! -d "$NODE_DIR" ] || fail "$NODE_DIR already exists"
for port in "$PROXY_PORT" "$DEAD_PORT"; do
  ! listens "$port" || fail "port $port is taken"
done

echo ""
echo "--- 1. a node starts and publishes with a dead endpoint first ---"
UPSTREAM="http://127.0.0.1:$HARDHAT_PORT" PROXY_PORT="$PROXY_PORT" node --input-type=module -e '
import http from "node:http";
const sent = [];
http.createServer(async (req, res) => {
  if (req.url === "/sent") return res.end(sent.join(" "));
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const upstream = await fetch(process.env.UPSTREAM, { method: "POST", headers: { "content-type": "application/json" }, body });
    const answer = await upstream.text();
    // The answer to a sent transaction is its hash.
    if (body.includes("eth_sendRawTransaction")) for (const { result } of [JSON.parse(answer)].flat()) if (typeof result === "string") sent.push(result);
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(answer);
  } catch { res.destroy(); }
}).listen(Number(process.env.PROXY_PORT), "127.0.0.1");
' &
PROXY_PID=$!
for _ in $(seq 1 20); do listens "$PROXY_PORT" && break; sleep 0.5; done
listens "$PROXY_PORT" || fail "the proxy did not start on port $PROXY_PORT"

ADDED=1
"$REPO_ROOT/scripts/devnet.sh" addnode "$NEW_NODE" edge > "$PROBE_LOG_DIR/multi-rpc-addnode.log" 2>&1 \
  || fail "addnode $NEW_NODE failed (see $PROBE_LOG_DIR/multi-rpc-addnode.log)"
"$REPO_ROOT/scripts/devnet.sh" stop-node "$NEW_NODE" >> "$PROBE_LOG_DIR/multi-rpc-addnode.log" 2>&1 \
  || fail "stop-node $NEW_NODE failed (see $PROBE_LOG_DIR/multi-rpc-addnode.log)"
node -e '
  const fs = require("fs");
  const [file, ...urls] = process.argv.slice(1);
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.chain.rpcUrl = urls[0];
  config.chain.rpcUrls = urls;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
' "$NODE_DIR/config.json" "http://127.0.0.1:$DEAD_PORT" "http://127.0.0.1:$PROXY_PORT" "http://127.0.0.1:$HARDHAT_PORT" \
  || fail "the endpoints could not be written to node $NEW_NODE's config"
"$REPO_ROOT/scripts/devnet.sh" restart-node "$NEW_NODE" > "$PROBE_LOG_DIR/multi-rpc-restart.log" 2>&1
node_up "$NEW_NODE" || fail "node $NEW_NODE did not start with a dead endpoint first (see $PROBE_LOG_DIR/multi-rpc-restart.log)"
ok "node $NEW_NODE started with a dead endpoint first"

# A node that has just started may still be learning about the graph, so this
# publish may take several attempts. The one after the cut may not.
publish rpc-probe-dead-first --within 180 || fail "node $NEW_NODE cannot publish with a dead endpoint first"
tx=$(sed -n 's/^published .*: \(0x[0-9a-fA-F]*\) to .*/\1/p' "$PUBLISH_LOG")
sent=$(curl -fsS --max-time 5 "http://127.0.0.1:$PROXY_PORT/sent")
case " $sent " in
  *" ${tx:-none} "*) ok "node $NEW_NODE published with a dead endpoint first, and sent transaction $tx through the proxy" ;;
  *) fail "node $NEW_NODE did not send transaction ${tx:-(unknown)} through the proxy, so stopping it would prove nothing; it sent: ${sent:-none}" ;;
esac

echo ""
echo "--- 2. the endpoint in use dies while the node runs ---"
kill "$PROXY_PID" 2>/dev/null
wait "$PROXY_PID" 2>/dev/null
PROXY_PID=""
! listens "$PROXY_PORT" || fail "the proxy still listens on port $PROXY_PORT"
publish rpc-probe-after-cut || fail "node $NEW_NODE cannot publish after the endpoint it used died"
ok "node $NEW_NODE published after the endpoint it used died"

# "skipped-…" is no verdict: the node was too busy to measure. Ask again.
states=""
for _ in $(seq 1 15); do
  health=$(body_of "$(api "$NEW_NODE" GET /api/chain/rpc-health)")
  states=$(printf '%s' "$health" | node -e '
    let d = ""; process.stdin.on("data", c => d += c).on("end", () => {
      try {
        const { rpcs } = JSON.parse(d);
        console.log(rpcs.some(rpc => String(rpc.status).startsWith("skipped")) ? "not measured" : rpcs.map(rpc => rpc.ok === true).join(" "));
      } catch { console.log("unreadable"); }
    });')
  [ "$states" = "not measured" ] || break
  sleep 2
done
[ "$states" != "not measured" ] || fail "node $NEW_NODE did not measure its endpoints within 30s; answered last: $health"
[ "$states" = "false false true" ] || fail "node $NEW_NODE reports its endpoints as '$states', expected 'false false true': $health"
ok "node $NEW_NODE reports two dead endpoints and one that works"

summary
