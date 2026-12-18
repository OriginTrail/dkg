#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
if AGENT_TOKEN="${AGENT_TOKEN-}" node -e 'process.exit(process.env.AGENT_TOKEN.trim() ? 0 : 1)'; then
  DKG_AUTH_TOKEN="$AGENT_TOKEN" dkg query --working-memory -q "${SPARQL:?Set SPARQL}" -- "${CONTEXT_GRAPH:?Set CONTEXT_GRAPH}"
else
  echo 'Set AGENT_TOKEN to the intended agent bearer token.' >&2
  false
fi
