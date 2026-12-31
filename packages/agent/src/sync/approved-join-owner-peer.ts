// SPDX-License-Identifier: Apache-2.0

import { resolveApprovedPrivateReplicaAuthorityWithinRuns } from '../approved-private-replica-proof-runs.js';
import type { DKGAgent } from '../dkg-agent.js';

export interface ApprovedJoinOwnerPeerInput {
  readonly contextGraphId: string;
  /** The wallet the graph id names. */
  readonly ownerAddress: string;
  /** The peer a pull would read from. */
  readonly remotePeerId: string;
  /** The local agent the owner approved for this graph, as this node holds it now. */
  readonly readApprovedAgent: () => string | undefined;
  readonly readMetadataRevision: () => string;
  /** Time limit of one run of the proof. */
  readonly timeoutMs: number;
}

/**
 * Whether `remotePeerId` answered this node's own join request for the graph
 * with the approval its membership rests on. A member pulls shared memory from
 * that peer also when its `agents` phonebook names no peer for the owner: an
 * Edge keeps no phonebook, and the peer already supplies the graph's definition
 * and member list.
 *
 * What holds is what the approved member's local proof says at this moment:
 * the approval belongs to the current request of a local agent, was sent by the
 * peer that request was addressed to, and names the wallet in the graph id;
 * the graph's own metadata names the same wallet and peer, lists the agent as a
 * member and holds its unexpired delegation to this node. A removal, a replaced
 * or rejected request and a changed owner therefore end it once this node's own
 * metadata or join state shows them; nothing is read from the chain.
 *
 * A failed read answers `false`: the pull is skipped and the next sync asks again.
 */
export async function isApprovedJoinOwnerPeer(
  agent: DKGAgent,
  input: ApprovedJoinOwnerPeerInput,
): Promise<boolean> {
  const { contextGraphId, remotePeerId, readApprovedAgent } = input;
  const approved = readApprovedAgent()?.toLowerCase();
  if (approved === undefined) return false;
  try {
    // Most connected peers are not the owner's; the full proof is for that one.
    const request = await agent.readRequesterJoinRequestState(contextGraphId, approved);
    if (request?.status !== 'approved' || request.curatorPeerId !== remotePeerId) return false;
    const proof = await resolveApprovedPrivateReplicaAuthorityWithinRuns(agent, contextGraphId, approved, {
      approvalStillHolds: () => readApprovedAgent()?.toLowerCase() === approved,
      readMetadataRevision: input.readMetadataRevision,
    }, { timeoutMs: input.timeoutMs });
    if (proof.kind !== 'proved') return false;
    const { authority } = proof.resolution;
    return authority.curatorPeerId === remotePeerId
      && authority.ownerAddress === input.ownerAddress.toLowerCase();
  } catch {
    return false;
  }
}
