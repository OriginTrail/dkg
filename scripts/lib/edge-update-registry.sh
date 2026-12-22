#!/usr/bin/env bash
# The gate and the CI fixture use the same pinned Verdaccio release.
edge_registry_version() { printf '%s' '6.7.2'; }
edge_registry_bind() { printf '127.0.0.1:%s' "${1:-4873}"; }

# Run in a child so the parent can stop the registry directly.
launch_edge_registry() { exec "$1" --listen "$2" --config "$3"; }
edge_registry_ready() { curl -fsS --max-time 2 "${1}-/ping" >/dev/null 2>&1; }

render_edge_registry() {
  local SCRATCH_ROOT="$1" EDGE_REGISTRY_BIND="$2" VERDACCIO_CONFIG="$3" NPMRC="$4"
  local uplink="${5:-https://registry.npmjs.org/}" VERDACCIO_STORAGE="$1/verdaccio-storage"
  local EDGE_REGISTRY_URL="http://$EDGE_REGISTRY_BIND/"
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
