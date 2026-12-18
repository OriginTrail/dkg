#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Reads the default wallet's chat-turns. See the guide for the legacy peer-ID request.
(
  unset DKG_AUTH_TOKEN
  dkg query agent-context --working-memory --assertion-name chat-turns --file docs/use-dkg/chat-working-memory.rq
)
