#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
(
  unset DKG_AUTH_TOKEN
  dkg query agent-context --working-memory --assertion-name chat-turns --file docs/use-dkg/chat-working-memory.rq
)
