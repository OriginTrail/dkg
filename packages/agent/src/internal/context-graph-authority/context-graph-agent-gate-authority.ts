// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import { selectUnregisteredReadSource, type ContextGraphReadAuthorityInput } from '../../context-graph-read-authority.js';
import type { DKGAgent } from '../../dkg-agent.js';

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
    const seen = new Set<string>();
    const accepted: string[] = [];
    for (const value of transportAuthority.participantAgents) {
      if (!ethers.isAddress(value)) continue;
      const checksum = ethers.getAddress(value);
      const key = checksum.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      accepted.push(checksum);
    }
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
  return resolveLegacyMetadataGate({
    ...input,
    checkAuthority: async () => conclusiveTransportGate(await input.getTransportAuthority()),
  });
}

/** null means local metadata is still eligible. A newer authority wins on
 * either side of the store read, even when the roster revision is stable. */
export async function resolveLegacyMetadataGate(
  input: Omit<ContextGraphAgentGateAuthorityInput, 'getTransportAuthority'> & {
    // Strict reads restart the whole decision, including the peer gate.
    attempts?: number;
    checkAuthority(phase: 'initial' | 'retry' | 'after-read'): Promise<ContextGraphAgentGateAuthority | null>;
  },
): Promise<ContextGraphAgentGateAuthority> {
  // A concurrent write to this graph's roster can invalidate a legacy roster
  // while its store read is in flight. Re-read the entire decision a bounded
  // number of times so a burst of roster changes does not strand SWM publishing.
  // Never return a roster captured before the final revision check.
  for (let attempt = 0; attempt < (input.attempts ?? 3); attempt += 1) {
    const conclusiveGate = await input.checkAuthority(attempt === 0 ? 'initial' : 'retry');
    if (conclusiveGate !== null) return conclusiveGate;

    const rosterRevision = input.readRosterRevision();
    const meta = await input.getLegacyMeta();
    // A private policy or registration can activate during the store read.
    const currentConclusiveGate = await input.checkAuthority('after-read');
    if (currentConclusiveGate !== null) return currentConclusiveGate;
    if (input.readRosterRevision() !== rosterRevision) continue;

    const seen = new Set<string>();
    const agents: string[] = [];
    let sawAgentGate = false;
    const revoked = new Set(meta.revokedAgents.map((address) => address.toLowerCase()));
    const add = (value: string | undefined) => {
      if (!value || !ethers.isAddress(value)) return;
      const checksum = ethers.getAddress(value);
      const key = checksum.toLowerCase();
      if (revoked.has(key) || seen.has(key)) return;
      seen.add(key);
      agents.push(checksum);
    };

    const subscriptionAgents = input.getSubscriptionAgents();
    if (subscriptionAgents.length > 0) sawAgentGate = true;
    for (const agentAddress of subscriptionAgents) add(agentAddress);

    if (meta.allowedAgents.length > 0 || meta.participantAgents.length > 0) sawAgentGate = true;
    for (const agentAddress of meta.allowedAgents) add(agentAddress);
    for (const agentAddress of meta.participantAgents) add(agentAddress);

    return sawAgentGate
      ? { kind: 'available', agentAddresses: agents }
      : { kind: 'ungated' };
  }
  return unavailableAuthority(
    'local-existence-unavailable',
    `Context graph "${input.contextGraphId}" metadata authority changed while resolving its agent gate`,
  );
}

/** Only entered after a strict legacy decision. Revalidate after the metadata
 * read and on retries without consulting transport authority. */
export async function resolveCallerMetadataGate(
  input: Omit<ContextGraphAgentGateAuthorityInput, 'getTransportAuthority'> & {
    getRegisteredAuthority(): ReturnType<DKGAgent['resolveCurrentRegisteredAuthority']>;
    sources(): Pick<ContextGraphReadAuthorityInput, 'resolveRfc64PrivateRoster' | 'hasAcceptedRfc64PublicPolicy' | 'isPendingMetadata'>;
  },
): Promise<string[] | null> {
  const gate = await resolveLegacyMetadataGate({
    ...input,
    attempts: 1,
    checkAuthority: async phase => {
      if (phase === 'initial') return null;
      const current = await input.getRegisteredAuthority();
      if (current.kind === 'unregistered'
        && selectUnregisteredReadSource(input.sources(), current).kind === 'legacy') return null;
      return { kind: 'unavailable', reason: 'local-existence-unavailable' };
    },
  });
  if (gate.kind === 'unavailable') throw new Error('Legacy read gate unavailable');
  return gate.kind === 'available' ? gate.agentAddresses : null;
}
