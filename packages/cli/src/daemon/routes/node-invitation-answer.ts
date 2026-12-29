// SPDX-License-Identifier: Apache-2.0

import type { UnlistedNodeInvitation } from '@origintrail-official/dkg-agent';

export interface NodeInvitationAnswer {
  invited: string;
  contextGraphId: string;
  /** Whether the node is on the graph's list of node ids. */
  nodeListed: boolean;
  /** What the owner does next, when it is not. */
  hint?: string;
}

/** The answer to an invitation by node id. */
export function nodeInvitationAnswer(
  invited: string, contextGraphId: string, unlisted: UnlistedNodeInvitation | undefined,
): NodeInvitationAnswer {
  if (unlisted?.nodeListed !== false) return { invited, contextGraphId, nodeListed: true };
  return {
    invited, contextGraphId, nodeListed: false,
    hint: 'The members of this private context graph are the agent addresses that its owner adds or lets in, so the node '
      + 'is not a member yet. Send its user the invite code to ask to join with, or add the agent address with '
      + `POST /api/context-graph/${encodeURIComponent(contextGraphId)}/add-participant. An agent that you added subscribes `
      + 'to the graph. While the graph is not registered on the chain, it asks to join with the invite code instead, and '
      + 'needs no approval for that.',
  };
}
