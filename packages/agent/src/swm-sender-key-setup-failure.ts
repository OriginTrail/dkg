// SPDX-License-Identifier: Apache-2.0

import {
  createContextGraphAuthorityError,
  isContextGraphAuthorityUnavailableMarker,
  type ContextGraphAuthorityUnavailableMarker,
} from './internal/context-graph-authority/context-graph-authority.js';

/** An agent none of whose keys took the Sender Key setup of a new epoch. */
export interface SwmSenderKeyRejectingAgent {
  readonly agentAddress: string;
  /** One `<recipientKeyId>: <message>` per key. */
  readonly reasons: readonly string[];
  /**
   * For an agent of this node: the first failure of its own acceptance that a
   * remote recipient would answer with a retryable ACK (`agent-gate-pending`).
   */
  readonly pendingLocally?: Error;
}

/**
 * The error an epoch distribution throws when at least one agent took none of
 * its packages.
 *
 * A remote recipient that cannot read the graph's agent gate yet answers
 * `agent-gate-pending`, and the sender keeps that package for a later retry.
 * This node's own agent fails the same way when its acceptance cannot read that
 * authority, but there is nothing to keep the package for: the pending queue
 * delivers over a peer route, and a node has none to itself. So when every agent
 * that took nothing is such an agent of this node, the epoch is never installed
 * and the setup fails as a typed, retryable authority failure; the caller sets
 * up a new epoch once the authority can be read (a promote is retried by its
 * queue). Any other rejection still ends the setup for good.
 */
export function swmSenderKeySetupFailure(agents: readonly SwmSenderKeyRejectingAgent[]): Error {
  const listed = agents.map((agent) => `${agent.agentAddress}: ${agent.reasons.join('; ')}`).join(' | ');
  if (!agents.every((agent) => agent.pendingLocally !== undefined)) {
    return new Error(`SWM Sender Key setup rejected by ${agents.length} agent(s): ${listed}`);
  }
  const authority = agents.map((agent) => agent.pendingLocally).find(
    (error): error is Error & ContextGraphAuthorityUnavailableMarker => isContextGraphAuthorityUnavailableMarker(error),
  );
  return createContextGraphAuthorityError(
    `SWM Sender Key setup is pending for ${agents.length} local agent(s) until their agent gate can be read: ${listed}`,
    authority
      ? { reason: authority.reason, ...(authority.detail === undefined ? {} : { detail: authority.detail }) }
      : { reason: 'chain-participant-authority-unavailable', detail: 'the local agent gate answered agent-gate-pending' },
  );
}
