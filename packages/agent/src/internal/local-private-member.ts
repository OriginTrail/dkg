// SPDX-License-Identifier: Apache-2.0
import { getAddress } from 'ethers';



/** A context graph member identity: a bare agent address or its `did:dkg:agent:` DID. */
export function memberAgentAddress(value: string): string | undefined {
  const match = /^(?:did:dkg:agent:)?(0x[0-9a-fA-F]{40})$/.exec(value.trim().replace(/^["']|["']$/g, '').replace(/^<|>$/g, ''));
  return match?.[1]?.toLowerCase();
}

/** Canonical wallet projection shared by local membership consumers.
 * Callers select the roles appropriate to their authority (signers exclude owners).
 * Preserve input order; apply revocation after normalizing bare addresses and DIDs.
 */
export function projectMemberAgents(values: readonly string[], revokedValues: readonly string[] = []): string[] {
  const revoked = new Set(revokedValues.map(memberAgentAddress));
  const seen = new Set<string>();
  for (const value of values) {
    const address = memberAgentAddress(value);
    if (address !== undefined && !revoked.has(address)) seen.add(address);
  }
  return [...seen].map(address => getAddress(address));
}

/**
 * Whether `meta` declares an explicit private policy (#865) and lists one of
 * `localAgents` among its allowed agents, participants, curators or creators,
 * and not among its revoked agents.
 */
export function isLocalPrivateMember(
  meta: {
    readonly accessPolicy?: string;
    readonly allowedAgents: readonly string[];
    readonly participantAgents: readonly string[];
    readonly curators: readonly string[];
    readonly creators: readonly string[];
    readonly revokedAgents: readonly string[];
  },
  localAgents: readonly (string | undefined)[],
): boolean {
  if (meta.accessPolicy?.trim().toLowerCase() !== 'private') return false;
  const members = new Set(projectMemberAgents(
    [...meta.allowedAgents, ...meta.participantAgents, ...meta.curators, ...meta.creators], meta.revokedAgents,
  ).map(memberAgentAddress));
  return localAgents.some((local) => (
    local !== undefined && members.has(memberAgentAddress(local))
  ));
}

/**
 * Whether `meta` lists one of `localAgents` among its allowed agents or
 * participants, and not among its revoked agents: on a curated public graph,
 * this node is one of the graph's members (#3421).
 */
export function listsLocalAllowedAgent(
  meta: {
    readonly allowedAgents: readonly string[];
    readonly participantAgents: readonly string[];
    readonly revokedAgents: readonly string[];
  },
  localAgents: readonly string[],
): boolean {
  const listed = new Set(projectMemberAgents([...meta.allowedAgents, ...meta.participantAgents], meta.revokedAgents).map(memberAgentAddress));
  return localAgents.some((local) => {
    const address = memberAgentAddress(local);
    return address !== undefined && listed.has(address);
  });
}
