#!/usr/bin/env bash
# Source this before starting the registry or building the scratch npm environment.
VERDACCIO_PORT="${VERDACCIO_PORT:-4873}"
VERDACCIO_VERSION="${VERDACCIO_VERSION:-6.7.2}"
EDGE_REGISTRY_BIND="127.0.0.1:$VERDACCIO_PORT"
EDGE_REGISTRY_URL="http://$EDGE_REGISTRY_BIND/"

render_edge_registry() {
  local SCRATCH_ROOT="$1" uplink="${2:-https://registry.npmjs.org/}"
  local VERDACCIO_STORAGE="$SCRATCH_ROOT/verdaccio-storage"
  VERDACCIO_CONFIG="$SCRATCH_ROOT/verdaccio-config.yaml"
  NPMRC="$SCRATCH_ROOT/.npmrc"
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
