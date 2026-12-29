// SPDX-License-Identifier: Apache-2.0

/** Shares that carry their author's own statement (`share-author-statement.ts` in the publisher), as the agent makes and takes them. */

import { AGENT_DID_PREFIX, createOperationContext, deriveCuratorDidFromCgId } from '@origintrail-official/dkg-core';
import type { ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { DKGAgentBase } from './dkg-agent-base.js';
import { DEFAULT_SWM_TTL_MS } from './dkg-agent-constants.js';
import type { DKGAgent } from './dkg-agent.js';
import { durableSyncEnabled } from './internal/lifecycle-sync-policy.js';
import { EXTERNAL_STATEMENT_PAUSE_MS, signShareStatement } from './share-statement-signer.js';
import { runSyncSingleFlight } from './sync-single-flight.js';
import { createContextGraphSyncDeadline } from './sync/requester/durable-sync-budget.js';
import { takeMemberProvenShares, type MemberProvenSharesResult } from './sync/requester/member-proven-shares.js';
import { createPrivateSwmRecoveryWindow, resolvePrivateSwmRecoveryBudgetMs } from './sync/requester/private-swm-recovery-budget.js';

export class ProvenShareMethods extends DKGAgentBase {
  /** The statement of a share that this node makes, signed as the asset's author, or nothing. Never throws. */
  async signShareStatement(this: DKGAgent, terms: ShareStatementTerms): Promise<Uint8Array | undefined> {
    return signShareStatement({
      deploymentId: this.chain?.deploymentId,
      authors: this.config?.authorSigners,
      keyOnNode: (address) => this.getCustodialAgentPrivateKey(address),
      onPause: (reason) => this.log.warn(
        createOperationContext('share', terms.shareOperationId),
        `The external signer gave no author statement for a share: ${reason}. `
          + `Shares go out without one for the next ${EXTERNAL_STATEMENT_PAUSE_MS / 60_000} minutes`,
      ),
    }, terms);
  }

  /**
   * Whether the phonebook lists the peer for a member of the private graph, and not for its owner. The owner's peer brings
   * the whole graph, a member's only {@link takeProvenSharesOf}. False when that can't be told. Never throws.
   */
  async isMemberPeerOf(this: DKGAgent, contextGraphId: string, peerId: string): Promise<boolean> {
    if (
      peerId === this.peerId || !durableSyncEnabled(this.config) || this.supersedingContextGraphIdFor(contextGraphId) !== null
      || this.resolveRfc64CompleteSwmProviderPeerIdsV1(contextGraphId).length > 0
    ) return false;
    try {
      const onPeer = (await this.discovery.findAgentAddressesByPeerId(peerId)).map((agent) => agent.toLowerCase());
      const owner = deriveCuratorDidFromCgId(contextGraphId)?.slice(AGENT_DID_PREFIX.length).toLowerCase();
      if (onPeer.length === 0 || owner === undefined || onPeer.includes(owner) || !await this.isPrivateContextGraph(contextGraphId)) return false;
      return (await this.getMemberRecoveryGate(contextGraphId) ?? []).some((member) => onPeer.includes(member.toLowerCase()));
    } catch {
      return false;
    }
  }

  /**
   * Take the shares that a member's node keeps of the private graph and that their authors state
   * (`sync/requester/member-proven-shares.ts`). Calls for one peer and graph share one run.
   */
  takeProvenSharesOf(this: DKGAgent, contextGraphId: string, peerId: string): Promise<MemberProvenSharesResult> {
    const source = 'catchup-foreground';
    const key = `member-shares:${contextGraphId}:${peerId}`;
    return runSyncSingleFlight(this, key, () => {
      const ctx = createOperationContext('sync');
      return this.runContextGraphSyncWithBackpressure(ctx, contextGraphId, 'swm_recovery', key, async () => {
        const window = createPrivateSwmRecoveryWindow(resolvePrivateSwmRecoveryBudgetMs());
        const handler = this.getOrCreateSharedMemoryHandler();
        const result = await takeMemberProvenShares({
          ctx,
          remotePeerId: peerId,
          contextGraphId,
          deploymentId: this.chain?.deploymentId,
          members: await this.getMemberRecoveryGate(contextGraphId) ?? [],
          ttlMs: this.config.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS,
          includeRootScope: this.rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId)
            || await this.rfc64PrivateRootSwmOnLegacyLaneV1(contextGraphId),
          createDeadline: () => createContextGraphSyncDeadline({ remainingContextGraphs: 1 }),
          admit: (deadline) => window.admitRound(deadline),
          fetchSyncPages: this.fetchSyncPages.bind(this),
          deleteCheckpoint: (checkpoint) => this.syncCheckpoints.delete(checkpoint),
          store: this.store,
          apply: (terms, statement, quads) => handler.applyStatedShare(terms, statement, quads, peerId),
        });
        this.log.info(ctx, `Shares of "${contextGraphId}" from member ${peerId.slice(-8)}: ${result.takenShares} taken, `
          + `${result.withoutProof} without their author's statement${result.completed ? '' : ', and not all of them could be read'}`);
        return result;
      }, { source });
    }, { scope: 'shared-memory', source });
  }
}
