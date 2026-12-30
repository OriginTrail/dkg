#!/usr/bin/env bash
# machine.sh tag REF          fetches the tag of a release
# machine.sh pack REF         on the build machine: builds the release REF as devnet.sh does and packs what the build made
# machine.sh unpack REF       puts that build where devnet.sh looks for it, so that it isn't built again
set -euo pipefail
cd "$(dirname "$0")/../.."
ref=${2:-}; [ -n "$ref" ] || { echo "usage: $0 tag|pack|unpack REF" >&2; exit 2; }
case $1 in
  tag)
    git fetch --quiet --depth 1 --no-tags origin "refs/tags/$ref:refs/tags/$ref"; git tag ;;
  pack)
    out=/tmp/old-build-$ref.tgz
    DKG_SKIP_EVM_BUILD=1 ./scripts/devnet.sh prepare-version "$ref"
    cd ".devnet-versions/$ref"
    git ls-files --others --ignored --exclude-standard --directory -z | grep -zvE '(^|/)(node_modules|\.turbo|target|artifacts|cache|coverage)/?$' | tar -czf "$out" --null -T -
    tar -tzf "$out" > /tmp/old-build-files.txt
    for file in packages/cli/dist/cli.js packages/cli/build-info.json; do grep -qx "$file" /tmp/old-build-files.txt || { echo "$file is missing in the build of $ref"; exit 1; }; done
    ls -l "$out" ;;
  unpack)
    dest=.devnet-versions/$ref; mkdir -p .devnet-versions
    git worktree add --force "$dest" "$ref"
    tar -xzf "/tmp/old-build-$ref.tgz" -C "$dest"; rm -f "/tmp/old-build-$ref.tgz"
    (cd "$dest" && pnpm install --frozen-lockfile --prefer-offline)
    node scripts/stamp-cli-build-info.mjs --check-devnet-cache "$dest" && echo "$ref is ready" || echo "ATTENTION: the build of $ref doesn't match its commit and will be made again" ;;
  *) echo "usage: $0 tag|pack|unpack REF" >&2; exit 2 ;;
esac
