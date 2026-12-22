#!/usr/bin/env bash
# The manual gate and script suite share the exact workspace lock.
edge_registry_bin() {
  local repo
  repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  if [ -n "${EDGE_VERDACCIO_BIN:-}" ]; then
    printf '%s' "$EDGE_VERDACCIO_BIN"
  elif [ -n "${VERDACCIO_VERSION:-}" ]; then
    # Only an explicit operator override may fetch a different version.
    node - "$1" "$VERDACCIO_VERSION" <<'JS'
const { execFileSync } = require('node:child_process');
const prefix = require('node:path').resolve(process.argv[2], 'registry-override');
execFileSync('npm', ['install', '--registry=https://registry.npmjs.org/', '--prefix', prefix,
  '--ignore-scripts', '--no-fund', '--no-audit', 'verdaccio@' + process.argv[3]],
  { timeout: 60000, killSignal: 'SIGKILL', stdio: ['ignore', 2, 2] });
process.stdout.write(prefix + '/node_modules/.bin/verdaccio');
JS
  else
    printf '%s' "$repo/node_modules/.bin/verdaccio"
  fi
}

# Run in a child so the parent can stop the registry directly.
launch_edge_registry() {
  local binary
  binary="$(edge_registry_bin "$1")" || exit 1
  exec "$binary" --listen "$2" --config "$3"
}
edge_registry_ready() { curl -fsS --max-time 2 "${1}-/ping" >/dev/null 2>&1; }

render_edge_registry() {
  local SCRATCH_ROOT="$1" uplink="${3:-https://registry.npmjs.org/}" VERDACCIO_STORAGE="$1/verdaccio-storage"
  EDGE_REGISTRY_BIND="127.0.0.1:${2:-4873}"
  EDGE_REGISTRY_URL="http://$EDGE_REGISTRY_BIND/"
  VERDACCIO_CONFIG="$1/verdaccio-config.yaml"
  NPMRC="$1/.npmrc"
  mkdir -p "$VERDACCIO_STORAGE"
cat > "$VERDACCIO_CONFIG" <<EOF
storage: $VERDACCIO_STORAGE
auth:
  htpasswd:
    file: $SCRATCH_ROOT/htpasswd
    # max_users: -1 disables registration but does NOT disable
    # anonymous access — \$anonymous below still works.
    max_users: -1
uplinks:
  npmjs:
    url: $uplink
packages:
  # First match owns this scope. A missing local tarball must fail.
  '@origintrail-official/*':
    access: \$anonymous
    publish: \$anonymous
    unpublish: \$anonymous
  '**':
    proxy: npmjs
    access: \$anonymous
    # Block accidental publishes of unrelated packages.
    publish: \$authenticated
log:
  type: stdout
  format: pretty
  level: warn
EOF

cat > "$NPMRC" <<EOF
registry=$EDGE_REGISTRY_URL
//$EDGE_REGISTRY_BIND/:_authToken=anon-token-for-verdaccio
@origintrail-official:registry=$EDGE_REGISTRY_URL
EOF
}
