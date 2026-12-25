#!/usr/bin/env bash
# upgrade.sh VERSION: the upgrade suite from a chosen release. It needs the image of the external Oxigraph, which only "devnet" lines fetch.
set -u
img=oxigraph/oxigraph@sha256:7532c1f9aa5f28c0dc6a4243198f7f6144017fab7429bf6c164a89fec9411767
for i in 1 2 3; do docker pull --quiet "$img" > /dev/null 2>&1 && docker tag "$img" oxigraph/oxigraph:latest && break; sleep $((i * 5)); done
export DEVNET_UPGRADE_FROM=$1 DEVNET_UPGRADE_RESULTS=/tmp/upgrade-$1
./scripts/devnet-test-upgrade.sh; code=$?
# What the nodes said when something failed; lines with tokens stay out.
[ "$code" = 0 ] || for f in .devnet/node*/daemon.log; do echo "== $f"; grep -aE " (WARN|ERROR) |Fatal|refus" "$f" | grep -viE "token|bearer" | tail -12 | cut -c1-260; done
exit "$code"
