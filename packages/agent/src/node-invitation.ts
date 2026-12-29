// SPDX-License-Identifier: Apache-2.0

import type { DKGAgent } from './dkg-agent.js';

/**
 * What an invitation by node id did, when it did not list the node. An
 * invitation that lists the node, or finds it listed, reports nothing.
 */
export interface UnlistedNodeInvitation {
  readonly nodeListed: false;
}

/**
 * Whether a graph without a list of node ids stays without one when its owner
 * invites a node. The members of a private graph are the wallet addresses its
 * owner has added or let in, and its owner is the first of them. A list of node
 * ids narrows them further, to the members on listed nodes, so the first
 * invitation does not start one. A list exists only where the owner wrote it
 * when the graph was made, or where an earlier version started it; every later
 * invitation adds to that one.
 */
export async function keepsMembersByWalletAlone(host: DKGAgent, contextGraphId: string): Promise<boolean> {
  return (await host.getCgMeta(contextGraphId)).hasAgentGate && host.isPrivateContextGraph(contextGraphId);
}
