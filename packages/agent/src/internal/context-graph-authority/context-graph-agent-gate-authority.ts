// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import { registeredContextGraphAuthorityUnavailableDependency } from '../../context-graph-authority-dependency.js';
import { ContextGraphReadAuthorityUnavailableError, selectUnregisteredReadSource, type ContextGraphReadAuthorityInput } from '../../context-graph-read-authority.js';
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
  const check = async () => conclusiveTransportGate(await input.getTransportAuthority());
  for (let attempt = 0; attempt < 3; attempt++) {
    const gate = await check();
    if (gate) return gate;
    const before = input.readRosterRevision();
    const meta = await input.getLegacyMeta();
    const current = await check();
    if (current) return current;
    if (input.readRosterRevision() === before) return deriveLegacyGate(meta, input.getSubscriptionAgents());
  }
  return unavailableAuthority(
    'local-existence-unavailable',
    `Context graph "${input.contextGraphId}" metadata authority changed while resolving its agent gate`,
  );
}

function deriveLegacyGate(
  meta: Awaited<ReturnType<ContextGraphAgentGateAuthorityInput['getLegacyMeta']>>,
  subscriptionAgents: ReturnType<ContextGraphAgentGateAuthorityInput['getSubscriptionAgents']>,
): ContextGraphAgentGateAuthority {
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
  if (subscriptionAgents.length > 0) sawAgentGate = true;
  for (const agentAddress of subscriptionAgents) add(agentAddress);
  if (meta.allowedAgents.length > 0 || meta.participantAgents.length > 0) sawAgentGate = true;
  for (const agentAddress of meta.allowedAgents) add(agentAddress);
  for (const agentAddress of meta.participantAgents) add(agentAddress);
  return sawAgentGate
    ? { kind: 'available', agentAddresses: agents }
    : { kind: 'ungated' };
}

/** The caller retries the full admission, including the peer gate, when
 * metadata changes. Preserve chain failure attribution during the recheck. */
export async function resolveCallerMetadataGate(
  input: Omit<ContextGraphAgentGateAuthorityInput, 'getTransportAuthority' | 'readRosterRevision'> & {
    getRegisteredAuthority(): ReturnType<DKGAgent['resolveCurrentRegisteredAuthority']>;
    sources(): Pick<ContextGraphReadAuthorityInput, 'resolveRfc64PrivateRoster' | 'hasAcceptedRfc64PublicPolicy' | 'isPendingMetadata'>;
  },
): Promise<string[] | null> {
  const meta = await input.getLegacyMeta();
  const current = await input.getRegisteredAuthority();
  if (current.kind === 'unavailable') {
    throw new ContextGraphReadAuthorityUnavailableError(input.contextGraphId, {
      source: 'registered-chain', reason: current.reason,
      dependency: registeredContextGraphAuthorityUnavailableDependency(current),
      detailCode: 'detailCode' in current ? current.detailCode : undefined,
    });
  }
  if (current.kind !== 'unregistered' || selectUnregisteredReadSource(input.sources(), current).kind !== 'legacy') {
    throw new ContextGraphReadAuthorityUnavailableError(input.contextGraphId, {
      source: current.kind === 'unregistered' ? 'legacy-local' : 'registered-chain',
      reason: 'read-authority-changed', dependency: 'local-state',
    });
  }
  const gate = deriveLegacyGate(meta, input.getSubscriptionAgents());
  return gate.kind === 'available' ? gate.agentAddresses : null;
}
