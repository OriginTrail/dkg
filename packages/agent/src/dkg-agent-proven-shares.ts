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
import { MemberShareList } from './sync/requester/member-share-list.js';
import { MemberSharePlaces } from './sync/requester/member-share-places.js';
import { createPrivateSwmRecoveryWindow, resolvePrivateSwmRecoveryBudgetMs } from './sync/requester/private-swm-recovery-budget.js';

/** What may cost a request to the chain: the graph's members, and its peers where this node's own approval names them. */
interface AskedMembers {
  readonly gate: readonly string[];
  readonly allowedPeers: string[] | undefined;
  /** The state of the graph's own settings here that the answer goes with. */
  readonly revision: string;
}

const placesOf = new WeakMap<DKGAgent, MemberSharePlaces>();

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

  /** The graph's members and peers as the chain has them now. Nothing while they can't be told, or keep changing here meanwhile. */
  async askMembersOf(this: DKGAgent, contextGraphId: string): Promise<AskedMembers | undefined> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const revision = this.contextGraphMetaProjection.readContextGraphAuthorityFactsRevision(contextGraphId);
      const gate = await this.getMemberRecoveryGate(contextGraphId);
      if (gate === null) return undefined;
      let allowedPeers: string[] | undefined;
      try {
        allowedPeers = await this.resolveApprovedPrivateReplicaSwmAllowedPeersOverride(contextGraphId);
      } catch {
        return undefined;
      }
      if (this.contextGraphMetaProjection.readContextGraphAuthorityFactsRevision(contextGraphId) === revision) return { gate, allowedPeers, revision };
    }
    return undefined;
  }

  /**
   * The members of that answer but for those that this node has removed since: none when no agent of this node is among them,
   * and nothing when the graph's own settings here have changed. Makes no request.
   */
  async membersWithThisNode(this: DKGAgent, contextGraphId: string, { gate, revision }: AskedMembers): Promise<string[] | undefined> {
    if (this.contextGraphMetaProjection.readContextGraphAuthorityFactsRevision(contextGraphId) !== revision) return undefined;
    const removed = new Set((await this.getCgMeta(contextGraphId)).revokedAgents.map((agent) => agent.toLowerCase()));
    const members = gate.map((member) => member.toLowerCase()).filter((member) => !removed.has(member));
    return [...this.localAgents.keys()].some((agent) => members.includes(agent.toLowerCase())) ? members : [];
  }

  /**
   * Take the shares that a member's node keeps of the private graph and that their authors state
   * (`sync/requester/member-proven-shares.ts`). Calls for one peer and graph share one run, and a later one goes on where
   * the last one stopped, while the member keeps its session.
   */
  takeProvenSharesOf(this: DKGAgent, contextGraphId: string, peerId: string): Promise<Omit<MemberProvenSharesResult, 'place'>> {
    const source = 'catchup-foreground';
    const key = `member-shares:${contextGraphId}:${peerId}`;
    return runSyncSingleFlight(this, key, () => {
      const ctx = createOperationContext('sync');
      return this.runContextGraphSyncWithBackpressure(ctx, contextGraphId, 'swm_recovery', key, async () => {
        const budgetMs = resolvePrivateSwmRecoveryBudgetMs();
        const window = createPrivateSwmRecoveryWindow(budgetMs);
        const roundEnd = () => createContextGraphSyncDeadline({ remainingContextGraphs: 1 });
        // Without a budget for further rounds, the whole call has the time of one.
        const callEnd = budgetMs === 0 ? roundEnd() : Infinity;
        const handler = this.getOrCreateSharedMemoryHandler();
        const places = placesOf.get(this) ?? new MemberSharePlaces();
        placesOf.set(this, places);
        const list = new MemberShareList<AskedMembers>({
          ask: () => this.askMembersOf(contextGraphId), membersNow: (asked) => this.membersWithThisNode(contextGraphId, asked),
        });
        /** The settings here as of now, with the peers of the last answer. */
        const settings = async () => {
          const [meta, allowedPeers] = [await this.getCgMeta(contextGraphId), list.answer?.allowedPeers];
          return allowedPeers === undefined ? meta : { ...meta, allowedPeers };
        };
        const { place, ...result } = await takeMemberProvenShares({
          ctx,
          place: places.take(key),
          remotePeerId: peerId,
          contextGraphId,
          deploymentId: this.chain?.deploymentId,
          members: (startOfPart) => list.members(startOfPart),
          ttlMs: this.config.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS,
          includeRootScope: this.rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId)
            || await this.rfc64PrivateRootSwmOnLegacyLaneV1(contextGraphId),
          createDeadline: () => Math.min(roundEnd(), callEnd),
          admit: (deadline) => window.admitRound(deadline),
          fetchSyncPages: this.fetchSyncPages.bind(this),
          deleteCheckpoint: (checkpoint) => this.syncCheckpoints.delete(checkpoint),
          store: this.store,
          signal: this.node.stopSignal ?? undefined,
          onStopped: (cause) => this.log.warn(ctx, `Taking shares of "${contextGraphId}" from member ${peerId.slice(-8)} stopped: ${cause instanceof Error ? cause.message : String(cause)}`),
          apply: (terms, statement, quads) => handler.applyStatedShare(terms, statement, quads, peerId, settings),
        });
        if (place) places.keep(key, place);
        this.log.info(ctx, `Shares of "${contextGraphId}" from member ${peerId.slice(-8)}: ${result.takenShares} taken, `
          + `${result.withoutProof} without their author's statement, ${result.notLookedAt} not looked at${result.completed ? '' : ', and not all of them could be read'}`);
        return result;
      }, { source });
    }, { scope: 'shared-memory', source });
  }
}
