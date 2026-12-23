#!/usr/bin/env bash
# Own a separate five-node devnet. devnet.sh prints credentials on start,
# so keep its output in a private directory, outside the recording.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/../.." && pwd)"
export DEVNET_DIR="$here/.devnet"
export NUM_CORE_NODES=4 DEVNET_ENABLE_SEMANTIC_RUNTIME=1
export HARDHAT_PORT="${HARDHAT_PORT:-28545}" API_PORT_BASE="${API_PORT_BASE:-29201}"
export LIBP2P_PORT_BASE="${LIBP2P_PORT_BASE:-30101}" DEVNET_OXIGRAPH_BASE="${DEVNET_OXIGRAPH_BASE:-27900}"
export DEVNET_BLAZEGRAPH_PORT="${DEVNET_BLAZEGRAPH_PORT:-28949}" DEVNET_DOCKER_NAME_PREFIX=mp-search-devnet
export DEVNET_NODE_READY_TIMEOUT=180 DEVNET_STOP_PORT_SWEEP=0
# Persist approved Programs and ontology assets through seller restarts.
export DEVNET_MANAGED_OXIGRAPH_ONLY=1
cd "$root"
mkdir -p "$DEVNET_DIR"
case "${1:-}" in
  start)
    if [[ -e "$DEVNET_DIR/node1/config.json" || -e "$DEVNET_DIR/hardhat/hub_address" ]]; then
      echo 'A search devnet already exists. Use its running nodes or stop it and move the .devnet directory aside.' >&2
      exit 1
    fi
    node --input-type=module <<'NODE'
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function')
  throw new Error('The Graph Computer requires Node 26 or newer');
const Database = createRequire(process.cwd()+'/packages/cli/package.json')('better-sqlite3');
new Database(':memory:').close();
const { HARDHAT_PORT, API_PORT_BASE, LIBP2P_PORT_BASE, DEVNET_OXIGRAPH_BASE, DEVNET_BLAZEGRAPH_PORT } = process.env;
const range = (base, n) => Array.from({length:n},(_,i) => Number(base) + i);
const ports = [Number(HARDHAT_PORT), ...range(API_PORT_BASE,5), ...range(LIBP2P_PORT_BASE,5),
  ...range(Number(DEVNET_OXIGRAPH_BASE) + 1,5), Number(DEVNET_BLAZEGRAPH_PORT)];
if (new Set(ports).size !== ports.length) throw new Error('Overlapping local ports');
for (const port of ports) await new Promise((ok, fail) => {
  const socket = createServer();
  socket.once('error',fail).listen(port,'127.0.0.1',() => socket.close(ok));
});
NODE
    deployment=packages/evm-module/deployments/localhost_contracts.json
    if ! git diff --quiet HEAD -- "$deployment"; then
      echo "Keep the existing local deployment in its own checkout before starting a new chain." >&2
      exit 1
    fi
    deployments=packages/evm-module/deployments
    if [[ -e "$deployments/hardhat_contracts.json" || -e "$deployments/localhost" ]]; then
      echo "Use a clean checkout or move existing local Hardhat deployment artifacts aside." >&2
      exit 1
    fi
    cp -p "$deployment" "$DEVNET_DIR/original-deployment.json"
    restore_deployment() {
      if [[ -d "$deployments/localhost" ]]; then
        mv "$deployments/localhost" "$DEVNET_DIR/deployment-artifacts"
      fi
      cp -p "$DEVNET_DIR/original-deployment.json" "$deployment"
    }
    trap restore_deployment EXIT
    echo "Starting Hardhat on 127.0.0.1:$HARDHAT_PORT, four Core nodes and one Edge buyer"
    if ! ./scripts/devnet.sh start 5 >"$DEVNET_DIR/start.log" 2>&1; then
      echo "Startup failed. Inspect $DEVNET_DIR/start.log locally (contains private devnet data)." >&2
      exit 1
    fi
    echo "Devnet ready. Node APIs start at 127.0.0.1:$API_PORT_BASE."
    ;;
  stop|status) ./scripts/devnet.sh "$1" 5 ;;
  restart-node)
    [[ "${2:-}" =~ ^[1-5]$ ]] || exit 2
    ./scripts/devnet.sh restart-node "$2" > "$DEVNET_DIR/restart-$2.log" 2>&1
    ;;
  *) echo 'Usage: bash local/network.sh start|status|stop|restart-node N' >&2; exit 2 ;;
esac
