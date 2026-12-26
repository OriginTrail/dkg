// SPDX-License-Identifier: Apache-2.0

/**
 * Which of this node's agents a graph belongs to: the one it asks to join with,
 * or was approved as. The graph is fetched as that agent. A join by hand and one
 * that the node does by itself (`listed-member-join.ts`) share these rules.
 */

import { createOperationContext } from '@origintrail-official/dkg-core';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { nudgeJoinApprovalMetadataRecovery } from './join-approval-metadata-refetch.js';
import { withRequesterJoinGraphLock } from './requester-join-locks.js';
import { joinRequestOfUser, type IsNextJoinRequest } from './requester-join-state-record.js';

export class RequesterJoinIntentMethods extends DKGAgentBase {
  /**
   * Remember which local agent asks to join, so that the first sync after the
   * approval is made as that agent. The last request wins. The returned call
   * takes that back for a request that did not go out: a graph nobody asked to
   * join must not wait for a curator. The agent that was there before comes
   * back only while its own request is open or approved. With `unlessApproved`
   * an approval that arrived meanwhile keeps the entry. `previous` is the
   * agent's own join state from before this request was recorded.
   */
  async rememberJoinIntent(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    previous: { readonly status: string } | null = null,
  ): Promise<(unlessApproved?: boolean) => Promise<void>> {
    const intents = this.localApprovedAgentByCG;
    const joining = agentAddress.toLowerCase();
    const signsHere = [...this.localAgents.values()]
      .some((agent) => agent.privateKey && agent.agentAddress.toLowerCase() === joining);
    if (!signsHere) return async () => {};
    const statusOf = async (agent: string) => {
      try {
        return (await this.readRequesterJoinRequestState(contextGraphId, agent))?.status;
      } catch {
        return 'unread' as const;
      }
    };
    const current = intents.get(contextGraphId);
    // An approval kept by an older version has no request on record.
    const recorded = current === undefined || (current === joining ? previous : await statusOf(current));
    const approvedUnrecorded = recorded ? undefined : current;
    const before = intents.get(contextGraphId);
    intents.set(contextGraphId, joining);
    return async (unlessApproved = false) => {
      if (unlessApproved && await statusOf(joining) === 'approved') return;
      const status = before === undefined ? undefined : await statusOf(before);
      if (intents.get(contextGraphId) !== joining) return;
      const holds = status === undefined ? before === approvedUnrecorded : status !== 'rejected';
      if (before !== undefined && holds) intents.set(contextGraphId, before);
      else intents.delete(contextGraphId);
    };
  }

  /**
   * The curator approved this agent: the graph is fetched as it from now on.
   * An approval of a request that the node sent, also one it sent again for the
   * user, leaves the graph to another agent that they asked for by hand
   * meanwhile. It is not remembered once `isWithdrawn` says that the user has
   * left. The approval is stored by now, so a store that cannot be read does not
   * stop it: an agent that is remembered for the graph already then stays.
   */
  async rememberApprovedAgent(
    this: DKGAgent, contextGraphId: string, agentAddress: string, isWithdrawn: () => boolean,
  ): Promise<void> {
    const approved = agentAddress.toLowerCase();
    await withRequesterJoinGraphLock(this, contextGraphId, async () => {
      let isOthers = false;
      try {
        // Its own request is not read from the store: the approval has just been recorded.
        const own = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
        if (own?.origin !== 'manual') {
          const ofUser = joinRequestOfUser(
            await this.readRequesterJoinRequestSummaries(contextGraphId, [...this.localAgents.keys()]),
          );
          isOthers = ofUser !== undefined && ofUser.agentAddress.toLowerCase() !== approved;
        }
      } catch (error) {
        isOthers = this.localApprovedAgentByCG.has(contextGraphId);
        this.log.debug(
          createOperationContext('sync'),
          `Could not read the join requests for "${contextGraphId}" beside its approval: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (isWithdrawn() || isOthers) return;
      this.localApprovedAgentByCG.set(contextGraphId, approved);
    });
  }

  /**
   * Fetch the metadata of a graph whose curator approved this agent. An
   * approval of an on-demand subscription is not restored after a restart, so
   * a new subscription goes on from the request state. It is read again here,
   * for its curator, and because the approval may have ended meanwhile.
   * Resolves false, and changes nothing, when `isNext` says no: the user may
   * have asked for another agent, or left the graph.
   */
  async resumeListedMemberApproval(
    this: DKGAgent, contextGraphId: string, agentAddress: string, isNext: IsNextJoinRequest,
  ): Promise<boolean> {
    return withRequesterJoinGraphLock(this, contextGraphId, async () => {
      const state = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      // Read last: a request made by hand waits for this lock, and the user can leave the graph at any await.
      const requests = await this.readRequesterJoinRequestSummaries(contextGraphId, [...this.localAgents.keys()]);
      if (!isNext(requests)) return false;
      if (state?.status !== 'approved' || state.curatorPeerId === undefined) return true;
      // The recovery fetches as the agent remembered here, which can be one that is no longer listed.
      this.localApprovedAgentByCG.set(contextGraphId, agentAddress.toLowerCase());
      nudgeJoinApprovalMetadataRecovery(this, contextGraphId, state.curatorPeerId);
      return true;
    });
  }
}
