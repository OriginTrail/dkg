#!/usr/bin/env bash
# Live-devnet regression for #1561. A temporary node uses two logical RPC
# endpoints behind a fault proxy. For the block of each transaction the publish
# sends, the proxy answers eth_getBlockByNumber with 429 until BOTH endpoints
# have refused it (one complete throttled pool), and forwards it afterwards. The
# publish must read that block again and confirm.
#
# The proxy starts refusing just before the publish. A 429 on whatever block the
# node reads first after its start would be spent before the publish begins.
#
# The temporary node gets the devnet's local chain-request budget: under test is
# the answer to an endpoint that throttles, not the node's own budget.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$ROOT/.devnet}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
UPSTREAM="${DEVNET_RPC:-http://127.0.0.1:8545}"
PROXY_PORT="${THROTTLE_PROXY_PORT:-18561}"
NODE="${THROTTLE_TEST_NODE:-7}"
NODE_DIR="$DEVNET_DIR/node$NODE"
CG="${DEVNET_CONTEXT_GRAPH:-devnet-test}"
proxy_pid=''

fail() { echo "[#1561] FAIL: $*" >&2; exit 1; }
cleanup() {
  "$ROOT/scripts/devnet.sh" stop-node "$NODE" >/dev/null 2>&1 || true
  rm -rf "$NODE_DIR"
  [[ -n "$proxy_pid" ]] && kill "$proxy_pid" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
[[ ! -d "$NODE_DIR" ]] || fail "$NODE_DIR already exists"

UPSTREAM="$UPSTREAM" PROXY_PORT="$PROXY_PORT" node --input-type=module <<'NODE' &
import http from 'node:http';
let armed = false;
const sent = new Set();   // transactions broadcast while armed
const blocks = new Map(); // block of such a transaction -> what each endpoint did with it
const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
};
http.createServer(async (req, res) => {
  if (req.url === '/arm') { armed = true; return json(res, 200, {}); }
  if (req.url === '/stats') return json(res, 200, { sent: [...sent], blocks: Object.fromEntries(blocks) });
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  let call = {};
  try { call = JSON.parse(body.toString()); } catch {}
  const block = call.method === 'eth_getBlockByNumber' ? blocks.get(call.params?.[0]) : undefined;
  if (block && !(block.refused['/a'] && block.refused['/b'])) {
    block.refused[req.url] = (block.refused[req.url] ?? 0) + 1;
    return json(res, 429, { error: 'Too Many Requests' });
  }
  const upstream = await fetch(process.env.UPSTREAM, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  const answer = Buffer.from(await upstream.arrayBuffer());
  let result;
  try { result = JSON.parse(answer.toString()).result; } catch {}
  if (block && result) block.served += 1;
  if (armed && call.method === 'eth_sendRawTransaction' && result) sent.add(result);
  if (call.method === 'eth_getTransactionReceipt' && result?.blockNumber && sent.has(call.params[0])
      && !blocks.has(result.blockNumber)) {
    blocks.set(result.blockNumber, { tx: call.params[0], refused: {}, served: 0 });
  }
  res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(answer);
}).listen(Number(process.env.PROXY_PORT), '127.0.0.1');
NODE
proxy_pid=$!
for _ in $(seq 1 20); do curl -fsS "http://127.0.0.1:$PROXY_PORT/stats" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fsS "http://127.0.0.1:$PROXY_PORT/stats" >/dev/null || fail "fault proxy did not start"

DEVNET_RPC_BUDGET=local "$ROOT/scripts/devnet.sh" addnode "$NODE" edge >/dev/null
"$ROOT/scripts/devnet.sh" stop-node "$NODE" >/dev/null
NODE_DIR="$NODE_DIR" PROXY_PORT="$PROXY_PORT" node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const path = join(process.env.NODE_DIR, 'config.json');
const config = JSON.parse(readFileSync(path, 'utf8'));
const base = `http://127.0.0.1:${process.env.PROXY_PORT}`;
config.chain.rpcUrl = `${base}/a`;
config.chain.rpcUrls = [`${base}/a`, `${base}/b`];
writeFileSync(path, JSON.stringify(config, null, 2));
NODE
"$ROOT/scripts/devnet.sh" restart-node "$NODE" >/dev/null

. "$ROOT/scripts/devnet-lib.sh"
for _ in $(seq 1 90); do
  [[ "$(code_of "$(api "$NODE" GET /api/status)")" == 200 ]] && break
  sleep 1
done
[[ "$(code_of "$(api "$NODE" GET /api/status)")" == 200 ]] || fail "temporary node not ready"
api "$NODE" POST /api/identity/ensure '{}' >/dev/null || true

name="issue-1561-$(date +%s)-$$"
share_statement "$NODE" "$CG" "$name" "urn:issue:1561:$name" "429 recovery probe" || fail "the asset was not shared, so there is nothing to publish"
exhaustions() { local status; status="$(api "$NODE" GET /api/status)"; field "$(body_of "$status")" chain.rpcExhaustions; }
exhaustions_before="$(exhaustions)"
curl -fsS "http://127.0.0.1:$PROXY_PORT/arm" >/dev/null || fail "fault proxy did not arm"
result="$(api "$NODE" POST "/api/knowledge-assets/$name/vm/publish" "{\"contextGraphId\":\"$CG\"}")"
stats="$(curl -fsS "http://127.0.0.1:$PROXY_PORT/stats")"
[[ "$(code_of "$result")" == 200 ]] || fail "publish failed: $(body_of "$result") (proxy: $stats)"
[[ "$(field "$(body_of "$result")" status)" == confirmed ]] || fail "publish not confirmed: $(body_of "$result")"
exhaustions_after="$(exhaustions)"
[[ -n "$exhaustions_before" && -n "$exhaustions_after" ]] || fail "the node reports no chain.rpcExhaustions"

# The publish's own transaction met a full throttled pool and its block was read
# again afterwards. Each such pool counts as one exhausted read at most.
STATS="$stats" TX="$(field "$(body_of "$result")" txHash)" EXHAUSTED=$((exhaustions_after - exhaustions_before)) node -e '
  const { sent, blocks } = JSON.parse(process.env.STATS);
  const hit = Object.values(blocks);
  const own = hit.find((block) => block.tx === process.env.TX);
  const stop = (why) => { console.error(why); process.exit(1); };
  if (!own) stop(`no block of the publish transaction ${process.env.TX || "(none)"} was seen`);
  if (!own.refused["/a"] || !own.refused["/b"]) stop("the 429 did not reach both endpoints");
  if (own.served < 1) stop("the refused block was never read again");
  if (Number(process.env.EXHAUSTED) > hit.length) stop(`${process.env.EXHAUSTED} exhausted reads for ${hit.length} throttled pools`);
  console.log(`[#1561] ${sent.length} transactions sent, ${hit.length} throttled pools, ${process.env.EXHAUSTED} exhausted reads counted`);
' || fail "the throttled publish did not go as expected: $stats"
echo "[#1561] PASS: publish confirmed after both RPC endpoints refused its block with 429"
