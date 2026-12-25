#!/usr/bin/env bash
#
# V10 Random Sampling devnet smoke test — drives the prover end-to-end
# against the local Hardhat-backed devnet.
#
# Preconditions:
#   ./scripts/devnet.sh start 6   must already be running. Devnet writes
#                                 `randomSampling.walPath` + a 5s tick
#                                 cadence into each core node's
#                                 config.json (see devnet.sh:create_node_config),
#                                 so the agent's bind layer schedules
#                                 RandomSamplingProver.tick() automatically
#                                 once identity registration completes.
#
# What this does (in order):
#   1. Validates devnet is running and core nodes (1-4) have on-chain
#      identities. Resolves auth token from .devnet/node1/auth.token.
#   2. Creates and registers a public context graph for this run and publishes
#      one asset of about 8 KB into it with the CLI. The contract draws a graph
#      by its value, which follows the size of its assets, and then an asset of
#      that graph. As the only asset of its graph, and larger than what the
#      other suites publish, this one is drawn every few challenges.
#   3. Takes a baseline of every core's proof journal and of the chain, then
#      opens new proof periods until every core has landed a proof since, and
#      one of those proofs is of the asset from step 2. Proofs from before the
#      baseline never count (lib/devnet-proof-journal.mjs has the exact rule,
#      which includes the receipt of the transaction).
#   4. Checks that every core's status route counted all the proofs that its
#      journal has since the baseline.
#   5. Reads the on-chain proof-period score of each core's proof: 0 fails.
#
# Exit codes:
#   0     every core landed a new on-chain proof, one of them of the new asset.
#   != 0  failure; the message carries each core's last journal entry.
#
# Knobs:
#   RS_ROUNDS   Proof periods to open at most (default 12, about 20 s each).
#   DEVNET_DIR  Override the devnet data dir (default `.devnet`).
#   HARDHAT_PORT  Override hardhat RPC port (default 8545).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEVNET_DIR="${DEVNET_DIR:-$REPO_ROOT/.devnet}"
HARDHAT_PORT="${HARDHAT_PORT:-8545}"
API_PORT_BASE="${API_PORT_BASE:-9201}"
RS_ROUNDS="${RS_ROUNDS:-12}"
NUM_CORE_NODES=4

CONTRACTS_JSON="$REPO_ROOT/packages/evm-module/deployments/localhost_contracts.json"
EVM_ABI_DIR="$REPO_ROOT/packages/evm-module/abi"

log()  { echo "[rs-test] $*"; }
fail() { log "FAIL: $*"; exit 1; }
# shellcheck source=devnet-publish-helpers.sh
source "$REPO_ROOT/scripts/devnet-publish-helpers.sh"
# shellcheck source=devnet-proof-helpers.sh
source "$REPO_ROOT/scripts/devnet-proof-helpers.sh"

# --- 1. Preconditions ---------------------------------------------------------

[ -f "$DEVNET_DIR/hardhat.pid" ] \
  || fail "devnet not running — start with ./scripts/devnet.sh start 6"
HARDHAT_PID=$(cat "$DEVNET_DIR/hardhat.pid")
kill -0 "$HARDHAT_PID" 2>/dev/null \
  || fail "stale hardhat pid file ($HARDHAT_PID)"

[ -f "$CONTRACTS_JSON" ] || fail "missing $CONTRACTS_JSON"
for abi in RandomSampling RandomSamplingStorage IdentityStorage; do
  [ -f "$EVM_ABI_DIR/${abi}.json" ] \
    || fail "missing ABI: $EVM_ABI_DIR/${abi}.json"
done

# Token used for HTTP auth from this script. Each devnet node owns the
# same shared token (devnet.sh writes it during start).
TOKEN_FILE="$DEVNET_DIR/node1/auth.token"
[ -f "$TOKEN_FILE" ] || fail "missing auth token at $TOKEN_FILE"
AUTH_TOKEN=$(tail -1 "$TOKEN_FILE" | tr -d '[:space:]')
[ -n "$AUTH_TOKEN" ] || fail "auth token empty in $TOKEN_FILE"

# Per-core preflight: identity registered, prover handle enabled.
log "Preflight: checking core nodes 1-${NUM_CORE_NODES} have identity + prover bound..."
for n in $(seq 1 $NUM_CORE_NODES); do
  port=$((API_PORT_BASE + n - 1))
  pidfile="$DEVNET_DIR/node${n}/devnet.pid"
  [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null \
    || fail "node ${n} not running"

  status_json=$(curl -sS --max-time 10 \
    -H "Authorization: Bearer $AUTH_TOKEN" \
    "http://127.0.0.1:${port}/api/random-sampling/status" 2>/dev/null || echo '{}')
  enabled=$(echo "$status_json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('enabled',False))" 2>/dev/null || echo 'False')
  identity=$(echo "$status_json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('identityId','0'))" 2>/dev/null || echo '0')
  if [ "$enabled" != "True" ]; then
    log "  node ${n}: prover DISABLED (identityId=${identity}). Status: $status_json"
    fail "node ${n} did not enable random sampling. Identity registration may still be pending — wait a few seconds and retry."
  fi
  log "  node ${n}: enabled=true, identityId=${identity}"
done

# --- 2. Publish the asset that has to be proven ------------------------------

STAMP="$(date +%s)"
CG_NAME="rs-proof-${STAMP}"
NODE_DIR="$DEVNET_DIR/node1"
DAEMON_LOG="$NODE_DIR/daemon.log"
CLI_JS="$REPO_ROOT/packages/cli/dist/cli.js"
[ -f "$CLI_JS" ] || fail "missing $CLI_JS (run pnpm run build)"
[ -f "$DAEMON_LOG" ] || fail "missing $DAEMON_LOG"

TMP_RDF_DIR=$(mktemp -d -t rs-publish.XXXXXX)
TMP_RDF="$TMP_RDF_DIR/fixture.nq"
trap 'rm -rf "$TMP_RDF_DIR" /tmp/rs-publish.log' EXIT

TOKEN_HEADER="Authorization: Bearer $AUTH_TOKEN"
CREATE_RESP=$(curl -sS --max-time 120 -X POST -H "$TOKEN_HEADER" -H 'Content-Type: application/json' \
  -d "{\"id\":\"${CG_NAME}\",\"name\":\"Random sampling ${STAMP}\",\"accessPolicy\":0,\"publishPolicy\":1,\"register\":true}" \
  "http://127.0.0.1:${API_PORT_BASE}/api/context-graph/create") || fail "context graph create request failed"
CG_NUMERIC_ID=$(devnet_json_field "$CREATE_RESP" '.onChainId') || CG_NUMERIC_ID=""
[ -n "$CG_NUMERIC_ID" ] || fail "context graph $CG_NAME was not registered on-chain: $CREATE_RESP"
log "Created $CG_NAME → on-chain cgId=$CG_NUMERIC_ID"

# SWM validation requires the named graph `did:dkg:context-graph:<NAME>` (the
# agent's local identifier; numeric on-chain ids are an implementation detail).
CG_NAME="$CG_NAME" STAMP="$STAMP" node -e '
  const { CG_NAME, STAMP } = process.env;
  for (let i = 0; i < 40; i++) {
    console.log(`<urn:test:rs-smoke:${STAMP}/${i}> <urn:test:predicate> "rs-devnet-smoke ${i} ${"payload ".repeat(12)}" <did:dkg:context-graph:${CG_NAME}> .`);
  }
' > "$TMP_RDF"

# Snapshot daemon log line count so we can find ONLY the new
# `On-chain confirmed` line written for this publish.
if [ -s "$DAEMON_LOG" ]; then
  BASELINE_LINES=$(wc -l < "$DAEMON_LOG" | tr -d ' ')
else
  BASELINE_LINES=0
fi

log "Publishing 40 quads into $CG_NAME (cgId=$CG_NUMERIC_ID) via CLI..."
# #1410 replaced the one-shot `dkg publish <cg> --file` with the two-step KA
# lifecycle: `ka create --share` (WM → finalize → SWM) then `ka publish` (→ VM).
RS_KA_NAME="rs-smoke-${STAMP}"
set +e
DKG_HOME="$NODE_DIR" node "$CLI_JS" ka create "$RS_KA_NAME" \
  --context-graph-id "$CG_NAME" --input-file "$TMP_RDF" --share \
  > /tmp/rs-publish.log 2>&1
PUBLISH_RC=$?
if [ $PUBLISH_RC -eq 0 ]; then
  DKG_HOME="$NODE_DIR" node "$CLI_JS" ka publish "$RS_KA_NAME" \
    --context-graph-id "$CG_NAME" \
    >> /tmp/rs-publish.log 2>&1
  PUBLISH_RC=$?
fi
set -e
if [ $PUBLISH_RC -ne 0 ]; then
  tail -n 30 /tmp/rs-publish.log >&2
  fail "CLI publish exited with $PUBLISH_RC"
fi

# Wait for the publisher's "On-chain confirmed: ... batchId=N tx=0x..."
# line. Without this, RandomSampling sees no KCs in the CG and the
# prover keeps reporting `no-eligible-kc` forever.
log "Waiting up to 60s for daemon 'On-chain confirmed' line..."
PUB_KC_ID=""
for _ in $(seq 1 60); do
  LINE=$(tail -n +"$((BASELINE_LINES + 1))" "$DAEMON_LOG" \
         | grep -E 'On-chain confirmed: UAL=.* batchId=[0-9]+ tx=0x[0-9a-fA-F]+' \
         | tail -n 1 || true)
  if [ -n "$LINE" ]; then
    PUB_KC_ID=$(printf '%s' "$LINE" | sed -E 's/.*batchId=([0-9]+).*/\1/')
    break
  fi
  sleep 1
done
[ -n "$PUB_KC_ID" ] || { tail -n 50 "$DAEMON_LOG" >&2; fail "publish did not confirm on-chain within 60s"; }
log "Publish OK (kaId=$PUB_KC_ID into cgId=$CG_NUMERIC_ID)"

# --- 3. Every core lands a new proof, one of them of the published asset ------

submitted_count() {
  local answer
  answer=$(curl -sS --max-time 10 -H "$TOKEN_HEADER" \
    "http://127.0.0.1:$((API_PORT_BASE + $1 - 1))/api/random-sampling/status" 2>/dev/null) || return 1
  devnet_json_field "$answer" '.loop?.submittedCount'
}

COUNT_BEFORE=()
for n in $(seq 1 $NUM_CORE_NODES); do
  COUNT_BEFORE[$n]=$(submitted_count "$n") || fail "node $n: cannot read the random-sampling status"
done
# shellcheck disable=SC2046
BASELINE=$(devnet_proof_baseline $(seq 1 $NUM_CORE_NODES)) || fail "could not take the proof baseline"
log "Baseline: $BASELINE"
log "Waiting for a new proof from every core and for one of kaId=$PUB_KC_ID (at most $RS_ROUNDS periods)..."
WAIT_RC=0
SEEN=$(devnet_wait_for_proofs "$BASELINE" "$PUB_KC_ID" every-core "$RS_ROUNDS") || WAIT_RC=$?
[ "$WAIT_RC" -ne 2 ] || fail "the proof journals could not be checked"
[ "$WAIT_RC" -eq 0 ] \
  || fail "no new proof from every core with one of kaId=$PUB_KC_ID within $RS_ROUNDS periods. Seen last: $SEEN"
ASSET_CORE=$(devnet_json_field "$SEEN" '.asset.core')
ASSET_TX=$(devnet_json_field "$SEEN" '.asset.txHash')
[ "$(devnet_json_field "$SEEN" '.asset.cgId')" = "$CG_NUMERIC_ID" ] \
  || fail "the proven asset is not in context graph $CG_NUMERIC_ID: $SEEN"
log "Core $ASSET_CORE proved the published asset: tx=$ASSET_TX"
log "Proofs since the baseline: $(devnet_json_field "$SEEN" '.proofs.map(p => `core${p.core}: cg ${p.cgId} period ${p.periodStartBlock}`).join(", ")')"

# --- 4. The status routes counted them ----------------------------------------

# A core writes the journal row just before it counts, so allow a moment.
for n in $(seq 1 $NUM_CORE_NODES); do
  LANDED=$(devnet_json_field "$SEEN" ".submitted[$n]")
  WANTED=$(( ${COUNT_BEFORE[$n]:-0} + LANDED ))
  COUNT_NOW=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    COUNT_NOW=$(submitted_count "$n") || COUNT_NOW=""
    [ "${COUNT_NOW:-0}" -ge "$WANTED" ] && break
    sleep 1
  done
  [ "${COUNT_NOW:-0}" -ge "$WANTED" ] \
    || fail "core $n landed $LANDED proof(s) since the baseline, but its status route reports submittedCount=${COUNT_NOW:-unreadable} (before: ${COUNT_BEFORE[$n]:-0}, expected at least $WANTED)"
done
log "Every core's status route counted its proofs"

# --- 5. Each of these proofs earned a score -----------------------------------

SCORES=$(
  cd "$REPO_ROOT/packages/evm-module" && \
  RPC_URL="http://127.0.0.1:${HARDHAT_PORT}" \
  CONTRACTS_JSON="$CONTRACTS_JSON" \
  ABI_DIR="$EVM_ABI_DIR" \
  SEEN="$SEEN" \
  node -e '
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

(async () => {
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const contracts = JSON.parse(fs.readFileSync(process.env.CONTRACTS_JSON, "utf8")).contracts;
  const rssAddr = contracts.RandomSamplingStorage?.evmAddress;
  if (!rssAddr) throw new Error("RandomSamplingStorage not deployed");
  const rssAbi = JSON.parse(fs.readFileSync(path.join(process.env.ABI_DIR, "RandomSamplingStorage.json"), "utf8"));
  const rss = new ethers.Contract(rssAddr, rssAbi, provider);
  const none = [];
  for (const p of JSON.parse(process.env.SEEN).proofs) {
    const score = await rss.getNodeEpochProofPeriodScore(BigInt(p.identityId), BigInt(p.epoch), BigInt(p.periodStartBlock));
    console.log(`core${p.core} period ${p.periodStartBlock}: score ${score}`);
    if (score === 0n) none.push(p.txHash);
  }
  if (none.length > 0) throw new Error("accepted proofs without a score: " + none.join(", "));
})().catch(e => { console.error("[verify-score] " + (e?.shortMessage || e?.message || String(e))); process.exit(1); });
' 2>&1
) || fail "getNodeEpochProofPeriodScore: $SCORES"
printf '%s\n' "$SCORES" | sed 's/^/[rs-test]   /'

log ""
log "=== Random Sampling devnet smoke: PASS ==="
log "  every core (1-${NUM_CORE_NODES}) landed a proof in a period opened after the publish"
log "  published asset:      $PUB_KC_ID (cgId=$CG_NUMERIC_ID)"
log "  proven by core:       $ASSET_CORE, tx $ASSET_TX"
log ""
exit 0
