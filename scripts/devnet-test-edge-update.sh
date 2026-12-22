#!/usr/bin/env bash
#
# RFC-41 Bundle B — Edge node npm-only update + rollback flow validation.
#
# Closes the §6.2 testing gap by exercising the production
# `performNpmUpdateEdge` and `dkg rollback` (Edge branch) code paths
# against a real `npm install -g` against a real (local) npm registry.
# Unit tests cover the LOGIC with mocked `exec`; this script covers
# the INTEGRATION:
#
#   * `npm install -g @origintrail-official/dkg@<v>` actually mutates
#     the global prefix.
#   * The installed `dkg` binary runs and reports the expected version.
#   * A minimal Edge `config.json` routes `dkg update` through the
#     `performNpmUpdateEdge` branch (rather than the slot branch).
#   * `dkg update <new-version>` reinstalls globally, writes
#     `~/.dkg/previous-version` containing the OLD version, and the
#     binary now reports `<new-version>`.
#   * `dkg rollback` reads `~/.dkg/previous-version` and reinstalls the
#     OLD version. Round-trip lands back on the original version.
#
# The script does NOT exercise `dkg init` (interactive; ~12 prompts).
# That command's monorepo guard + `--role` flag are covered by unit
# tests in `packages/cli/test/rfc-41-bundle-b.test.ts`. The runbook in
# `docs/devnet/EDGE_UPDATE_VALIDATION.md` documents the bypass.
#
# Verdaccio runs locally as the npm registry. Because the CLI declares
# 10+ `workspace:*` dependencies, the script must publish EVERY public
# workspace package at v1 (mirrors `.github/workflows/npm-publish.yml`),
# then bump the CLI to v2 and publish that one tarball. v2 CLI depends
# on v1 workspace deps already in verdaccio, so `npm install -g` works.
# The scratch npm prefix and scratch `DKG_HOME` are isolated under a
# per-run mktemp dir; no system state is touched.
#
# Flow:
#   1. mktemp scratch root → NPM_CONFIG_PREFIX, DKG_HOME, verdaccio storage.
#   2. Boot verdaccio on a free port (default 4873; override with VERDACCIO_PORT).
#   3. `pnpm pack` every public `packages/*` at HEAD → publish v1 of all.
#      Bump `packages/cli/package.json` → repack CLI only → publish v2.
#   4. `npm install -g @origintrail-official/dkg@<v1>` into the scratch prefix.
#   5. Bootstrap a minimal Edge `config.json` under DKG_HOME.
#   6. `dkg update <v2>` → assert previous-version file + new binary version.
#   7. `dkg rollback` → assert binary version back to v1.
#   8. Stop Verdaccio and remove the temporary scratch root unless kept.
#
# Exit 0 on full round-trip pass. Non-zero on any assertion failure
# with a clear "[edge-update] FAIL: ..." line on stderr.
#
# EDGE_VERDACCIO_BIN selects a local executable and takes precedence over
# VERDACCIO_VERSION, which installs that version into the temporary prefix.
# Both overrides must support the Verdaccio IPC readiness message
# {verdaccio_started:true} after binding and serve /-/ping. A wrapper must
# exec the binary or forward its IPC notification and stay in the group.
# EDGE_UPDATE_SCRATCH selects a parent for a fresh run directory.
# EDGE_UPDATE_KEEP_SCRATCH=1 preserves that child directory for diagnosis.
# Runtime: ~3-5 minutes (verdaccio cold-start + pack/publish of ~15
# workspace packages + two `npm install -g` round-trips dominate).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$REPO_ROOT/scripts/lib/edge-update-registry.mjs" "$REPO_ROOT"
