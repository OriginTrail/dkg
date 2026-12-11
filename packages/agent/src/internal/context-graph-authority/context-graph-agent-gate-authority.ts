// SPDX-License-Identifier: Apache-2.0

import { projectMemberAgents } from '../local-private-member.js';

import type {
  ContextGraphAgentGateAuthority,
  ContextGraphAgentGateUnavailableReason,
} from './context-graph-authority.js';
import type { SwmTransportAuthority } from './swm-transport-authority.js';

export interface ContextGraphAgentGateAuthorityInput {
  contextGraphId: string;
  getTransportAuthority(): Promise<SwmTransportAuthority>;
  /**
   * Must move whenever a fact that `getLegacyMeta` reports for this context
   * graph may have changed. A revision that also moves for other writes
   * refuses the gate on a busy node (GH#3069).
   */
  readRosterRevision(): number | string;
  getLegacyMeta(): Promise<{
    allowedAgents: readonly string[];
    participantAgents: readonly string[];
    revokedAgents: readonly string[];
  }>;
  getSubscriptionAgents(): readonly string[];
}

function unavailableAuthority(
  reason: ContextGraphAgentGateUnavailableReason,
  detail?: string,
): Extract<ContextGraphAgentGateAuthority, { kind: 'unavailable' }> {
  return {
    kind: 'unavailable',
    reason,
    ...(detail === undefined ? {} : { detail }),
  };
}

function conclusiveTransportGate(
  transportAuthority: SwmTransportAuthority,
): ContextGraphAgentGateAuthority | null {
  if (transportAuthority.kind === 'private-roster') {
    const accepted = projectMemberAgents(transportAuthority.participantAgents);
    return { kind: 'available', agentAddresses: accepted, conclusive: true };
  }
  if (transportAuthority.kind === 'unavailable') {
    return unavailableAuthority(transportAuthority.reason, transportAuthority.detail);
  }
  return null;
}

/**
 * Canonical signing/encryption gate precedence: registered chain, active
 * accepted RFC-64 private roster, then the legacy local projection.
 */
export async function resolveContextGraphAgentGateAuthorityDecision(
  input: ContextGraphAgentGateAuthorityInput,
): Promise<ContextGraphAgentGateAuthority> {
  // A concurrent write to this graph's roster can invalidate a legacy roster
  // while its store read is in flight. Re-read the entire decision a bounded
  // number of times so a burst of roster changes does not strand SWM publishing.
  // Never return a roster captured before the final revision check.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const conclusiveGate = conclusiveTransportGate(await input.getTransportAuthority());
    if (conclusiveGate !== null) return conclusiveGate;

    const rosterRevision = input.readRosterRevision();
    const meta = await input.getLegacyMeta();
    // A private policy or registration can activate during the store read.
    const currentConclusiveGate = conclusiveTransportGate(await input.getTransportAuthority());
    if (currentConclusiveGate !== null) return currentConclusiveGate;
    if (input.readRosterRevision() !== rosterRevision) continue;

    const subscriptionAgents = input.getSubscriptionAgents();
    const sawAgentGate = subscriptionAgents.length + meta.allowedAgents.length + meta.participantAgents.length > 0;
    const agents = projectMemberAgents([...subscriptionAgents, ...meta.allowedAgents, ...meta.participantAgents], meta.revokedAgents);

    return sawAgentGate
      ? { kind: 'available', agentAddresses: agents }
      : { kind: 'ungated' };
  }
  return unavailableAuthority(
    'local-existence-unavailable',
    `Context graph "${input.contextGraphId}" metadata authority changed while resolving its agent gate`,
  );
}
