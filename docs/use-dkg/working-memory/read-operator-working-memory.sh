#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The chat writer keeps the wallet or peer ID selected at daemon startup.
if DKG_OPERATOR_TOKEN="${DKG_OPERATOR_TOKEN-}" node -e 'process.exit(process.env.DKG_OPERATOR_TOKEN.trim() ? 0 : 1)'; then
  set -- agent-context --working-memory --assertion-name chat-turns --file docs/use-dkg/working-memory/chat-working-memory.rq
  if [ -n "${DKG_CHAT_OWNER-}" ]; then
    set -- "$@" --assertion-owner "$DKG_CHAT_OWNER"
  fi
  if [ -n "${DKG_CHAT_SUBGRAPH-}" ]; then
    set -- "$@" --sub-graph-name "$DKG_CHAT_SUBGRAPH"
  fi
  DKG_AUTH_TOKEN="$DKG_OPERATOR_TOKEN" dkg query "$@"
else
  echo 'Set DKG_OPERATOR_TOKEN to the target node operator bearer token.' >&2
  false
fi
