// SPDX-License-Identifier: Apache-2.0

/**
 * The agent has every member that is read from it when a peer's metadata page
 * is checked. The call sites cast it, because some of these are protected.
 */
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import type { DKGAgent } from '../src/index.js';
import type { PeerMetadataHost } from '../src/private-graph-member-proof.js';

type ProtectedMembers = Pick<PeerMetadataHost, 'chain' | 'localAgents' | 'localApprovedAgentByCG'>;

declare const agent: DKGAgent;
const publicMembers: Required<Omit<PeerMetadataHost, keyof ProtectedMembers>> = agent;

abstract class Agent extends DKGAgentBase {
  readonly protectedMembers: Required<ProtectedMembers> = {
    chain: this.chain, localAgents: this.localAgents, localApprovedAgentByCG: this.localApprovedAgentByCG,
  };
}

void publicMembers;
void Agent;
