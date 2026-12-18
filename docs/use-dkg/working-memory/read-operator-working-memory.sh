#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Reads the default wallet's chat-turns. See the guide for the legacy peer-ID request.
if DKG_OPERATOR_TOKEN="${DKG_OPERATOR_TOKEN-}" node -e 'process.exit(process.env.DKG_OPERATOR_TOKEN.trim() ? 0 : 1)'; then
  DKG_AUTH_TOKEN="$DKG_OPERATOR_TOKEN" dkg query agent-context --working-memory --assertion-name chat-turns --file docs/use-dkg/working-memory/chat-working-memory.rq
else
  echo 'Set DKG_OPERATOR_TOKEN to the target node operator bearer token.' >&2
  false
fi
