// SPDX-License-Identifier: Apache-2.0

/**
 * Which of this node's agents a graph belongs to: the one it asks to join with,
 * or was approved as. The graph is fetched as that agent. A join by hand and one
 * that the node does by itself (`listed-member-join.ts`) share these rules.
 * Also the user's own commands to subscribe and to leave a graph, and whether
 * they have left one that they asked to join.
 */

import { randomUUID } from 'node:crypto';
import { createOperationContext, deriveCuratorDidFromCgId } from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphSub } from './dkg-agent-types.js';
import { stripLiteral } from './dkg-agent-utils.js';
import type { ContextGraphSubscribeOptions, ContextGraphUnsubscribeOptions } from './context-graph-subscription-writer.js';
import { nudgeJoinApprovalMetadataRecovery } from './join-approval-metadata-refetch.js';
import { withRequesterJoinGraphLock } from './requester-join-locks.js';
import { joinRequestOfUser, type IsNextJoinRequest } from './requester-join-policy.js';
import {
  GRAPH_LEFT, NEVER_CLEARED, requesterJoinGraphSubject, REQUESTER_JOIN_ALL_GRAPHS, REQUESTER_JOIN_STATE_GRAPH,
  REQUESTER_JOIN_STATE_LAST_CLEAR, REQUESTER_JOIN_STATE_WANTED_SINCE, type RequesterJoinRequestState,
} from './requester-join-state-record.js';

/** What the user did last with each graph, as this process saw it. It goes before what is stored. */
interface GraphsLeft {
  /** By the hash of its name (`contextGraphWireId`). A new object each time, so a later change can be told from the same one before. */
  readonly byWireId: Map<string, { readonly left: boolean }>;
  /** Whether they left every other graph too, because they cleared all subscriptions. */
  readonly leftOthers: boolean;
  /** Settles once that clear is stored, or could not be. Who reads the store waits for it. */
  readonly storingClear?: Promise<unknown>;
}
const graphsLeft = new WeakMap<DKGAgent, GraphsLeft>();
function graphsLeftOf(agent: DKGAgent): GraphsLeft {
  const known = graphsLeft.get(agent) ?? { byWireId: new Map(), leftOthers: false };
  graphsLeft.set(agent, known);
  return known;
}

/**
 * Nodes that still have to save to disk what the user did last. It says so from before the write until a save has worked:
 * after one that failed, the store has the value in memory alone, and the same command again finds nothing to write.
 */
const unsaved = new WeakSet<DKGAgent>();

/**
 * Requests by hand that are being made, from their first moment, before any lock and any record, until they are on record
 * or came to nothing. So no other agent counts as the only one that asks meanwhile.
 */
const beingMade = new WeakMap<DKGAgent, Set<{ readonly wireId: string; readonly agentAddress: string }>>();

/**
 * A request by hand on its way. The user wants the graph with it, whatever they
 * left before. Until it went out that holds for this request alone: an approval of
 * an older one, which they had left, must not come back to life with it. It ends
 * with whatever the user does with the graph next.
 */
export interface UserGraphRequest {
  /** Whether they still want the graph with it. */
  readonly isWanted: () => boolean;
  /**
   * It went out: they want the graph from now on. Resolves once that is stored, or with the reason why it could not be:
   * if they had left the graph before, the node doesn't repeat the request after a restart then. Another request by hand
   * stores it. Never rejects.
   */
  readonly keep: () => Promise<string | undefined>;
  /** It did not go out, or was rejected at once, and there is nothing to keep. */
  readonly takeBack: () => void;
  /** It is on record by now, or never will be. To be called in any case. */
  readonly isMade: () => void;
}

/**
 * What is stored of that. `wantedSince` holds one value or none, or several after
 * a write that stopped halfway. After such a clear `lastClear` is an id that no
 * request and no graph has, so they count as left.
 */
async function readStoredWish(store: Pick<TripleStore, 'query'>, wireId?: string): Promise<{
  readonly clears: readonly string[]; readonly lastClear: string; readonly wantedSince: readonly string[];
}> {
  const result = await store.query(`SELECT ?clear ?since WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
    { <${REQUESTER_JOIN_ALL_GRAPHS}> <${REQUESTER_JOIN_STATE_LAST_CLEAR}> ?clear . }${wireId === undefined ? '' : `
    UNION { <${requesterJoinGraphSubject(wireId)}> <${REQUESTER_JOIN_STATE_WANTED_SINCE}> ?since . }`}
  } }`);
  // Not "nothing is stored": a leave would be missed, and stay beside what is written next.
  if (result.type !== 'bindings') throw new Error('what the user did last with their context graphs could not be read');
  const valuesOf = (name: string) => result.bindings
    .flatMap((row) => (row[name] ? [stripLiteral(row[name])] : []));
  const clears = valuesOf('clear').sort();
  return { clears, lastClear: clears.join(' ') || NEVER_CLEARED, wantedSince: valuesOf('since') };
}

/** What the user did last with a graph. It may be asked at any later moment, and then says what holds by then. */
export interface GraphWish {
  /** For a request of theirs that goes on record now ({@link RequesterJoinRequestState.wantedSince}); `asking`: that request, when it is by hand. */
  readonly wantedSince: (asking?: Pick<UserGraphRequest, 'isWanted'>) => string;
  /** Whether they have left the graph since that request, or undefined when nobody knows. */
  readonly hasLeft: (request: Pick<RequesterJoinRequestState, 'wantedSince'>) => boolean | undefined;
}

type UserGraphChange = 'left' | 'subscribed' | 'asked for';

export class RequesterJoinIntentMethods extends DKGAgentBase {
  /** The user subscribes the graph. What the node does by itself goes through `startContextGraphSubscription`. */
  subscribeToContextGraph(this: DKGAgent, contextGraphId: string, options?: ContextGraphSubscribeOptions): ContextGraphSub {
    const subscription = this.startContextGraphSubscription(contextGraphId, options);
    void this.noteUserGraphChange(contextGraphId, 'subscribed');
    return subscription;
  }

  /**
   * The user subscribes a graph that is subscribed already in the way they ask for, which the node may have done by
   * itself. The subscription stays as it is, and the user wants the graph from now on.
   */
  confirmContextGraphSubscription(this: DKGAgent, contextGraphId: string): void {
    void this.noteUserGraphChange(contextGraphId, 'subscribed');
    this.requestListedMemberJoin(contextGraphId);
  }

  /** The user leaves the graph. What the node does by itself goes through `endContextGraphSubscription`. */
  unsubscribeFromContextGraph(this: DKGAgent, contextGraphId: string, options?: ContextGraphUnsubscribeOptions): void {
    this.endContextGraphSubscription(contextGraphId, options);
    void this.noteUserGraphChange(contextGraphId, 'left');
  }

  /**
   * The same for a caller that tells the user it is done: resolves once it is stored that they left. Rejects when
   * that could not be stored. The subscription has ended by then and the leave counts, but only while this process
   * runs. Another leave then stores it.
   */
  async leaveContextGraph(this: DKGAgent, contextGraphId: string): Promise<void> {
    this.endContextGraphSubscription(contextGraphId);
    await this.storeUserGraphChange(contextGraphId, 'left');
  }

  /**
   * The same for an agent that may do it only as the one that asks to join, because it withdraws the requests of every
   * agent of this node: anyone can file a request, also one that no curator has seen yet, so it gives no say over that of
   * another agent. Resolves false, and does nothing, when another agent has a request that isn't rejected, or is making
   * one, when this one has none, and when that can't be read, also because the node could not load all of its agents at
   * its start: requests are found by their agents. No request comes between the look and the leave: the node's
   * own ones wait for the lock, and one by hand is known from its first moment.
   *
   * A request is kept under the id it was made with, the graph's name or its hash, and a name has both. A hash alone
   * doesn't tell the name, nor whether another agent has asked by it, so there the answer is no. An earlier version kept
   * the hash as it was typed. Any spelling finds what is kept under the hash in small letters or in capitals. The node
   * repeats one that was typed with only some capitals under the spelling of its subscription, which is looked at too.
   */
  async leaveAsOnlyJoinRequester(
    this: DKGAgent, contextGraphId: string, agentAddress: string | undefined, options: { readonly keepSubscription?: true } = {},
  ): Promise<boolean> {
    const wireId = this.wireIdOfGraph(contextGraphId);
    if (wireId === undefined || contextGraphId.toLowerCase() === wireId || this.mayMissLocalAgents) return false;
    const leave = await withRequesterJoinGraphLock(this, wireId, async () => {
      const spellings = [wireId, ...[...this.subscribedContextGraphs.keys()].filter((id) => id.toLowerCase() === wireId)];
      const onRecord = await Promise.all([contextGraphId, ...new Set(spellings)].map((id) => this.readRequesterJoinRequestSummaries(id)))
        .catch(() => undefined);
      if (onRecord === undefined) return undefined;
      // Nothing is waited for from here until the leave counts.
      const asking = [
        ...onRecord.flat().filter(({ status }) => status !== 'rejected'),
        ...[...beingMade.get(this) ?? []].filter((request) => request.wireId === wireId),
      ];
      const own = agentAddress?.toLowerCase();
      if (asking.length === 0 || asking.some((request) => request.agentAddress.toLowerCase() !== own)) return undefined;
      if (options.keepSubscription !== true) this.endContextGraphSubscription(contextGraphId);
      return { stored: this.storeUserGraphChange(contextGraphId, 'left') };
    });
    await leave?.stored; // Without the lock: the store can take long.
    return leave !== undefined;
  }

  /**
   * The user has left the graph, or wants it: they subscribed it, or asked to join
   * by hand. It counts at once for an approval that is being applied, and is
   * stored for one that arrives after a restart, which ends an on-demand
   * subscription without the user leaving. All these writes keep their order, also
   * with those of `noteUserLeftAllGraphs`, and a stop waits for them. The id may
   * still be the hash of the graph's name: it is the same record. Resolves once it
   * is stored, or could not be, and never rejects.
   */
  async noteUserGraphChange(this: DKGAgent, contextGraphId: string, change: UserGraphChange): Promise<void> {
    await this.storeUserGraphChange(contextGraphId, change).catch(() => undefined);
  }

  /** The same, but rejects when it could not be stored. The log says so either way. */
  private async storeUserGraphChange(this: DKGAgent, contextGraphId: string, change: UserGraphChange): Promise<void> {
    const left = change === 'left';
    const wireId = this.wireIdOfGraph(contextGraphId);
    if (wireId === undefined) return;
    graphsLeftOf(this).byWireId.set(wireId, { left });
    if (!this.canHaveRepeatedJoinRequest(contextGraphId, wireId)) return;
    await this.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {
      await this.storeGraphLeft(wireId, left);
      await this.saveUserGraphChanges();
    }).catch((error: unknown) => {
      this.log.warn(
        createOperationContext('system'),
        `Could not store that "${contextGraphId}" was ${change}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    });
  }

  /** The user asks to join the graph by hand, as this agent. */
  userAsksForGraph(this: DKGAgent, contextGraphId: string, agentAddress: string): UserGraphRequest {
    const wireId = this.wireIdOfGraph(contextGraphId);
    const making = beingMade.get(this) ?? new Set();
    beingMade.set(this, making);
    const request = { wireId: wireId ?? contextGraphId, agentAddress };
    making.add(request);
    const known = graphsLeftOf(this);
    const lastChange = () => (wireId === undefined ? undefined : known.byWireId.get(wireId));
    const before = lastChange();
    let isOver = wireId === undefined;
    // A clear of all subscriptions begins a new record of the changes.
    const isWanted = () => !isOver && graphsLeft.get(this) === known && lastChange() === before;
    return {
      isWanted,
      keep: async () => {
        if (!isWanted()) return undefined;
        return this.storeUserGraphChange(contextGraphId, 'asked for')
          .then(() => undefined, (error: unknown) => (error instanceof Error ? error.message : String(error)));
      },
      takeBack: () => { isOver = true; },
      isMade: () => { making.delete(request); },
    };
  }

  /**
   * The user clears all subscriptions, and leaves every graph with that, also one
   * that they asked to join and whose on-demand subscription ended with a restart.
   * It is stored as a new id of the last clear: what they wanted since an earlier
   * one, they have left (`wantedSince`). So nothing has to be found or written
   * again, neither a request nor a write of one that is under way. All of it counts
   * at once. Rejects when it could not be stored for the time after a restart:
   * another clear then stores it.
   */
  async noteUserLeftAllGraphs(this: DKGAgent): Promise<void> {
    const row = { graph: REQUESTER_JOIN_STATE_GRAPH, subject: REQUESTER_JOIN_ALL_GRAPHS, predicate: REQUESTER_JOIN_STATE_LAST_CLEAR };
    const clearing = this.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {
      const { clears } = await readStoredWish(this.store);
      unsaved.add(this);
      await this.store.insert([{ ...row, object: `"${randomUUID()}"` }]);
      for (const clear of clears) await deleteByPatternWithoutCount(this.store, { ...row, object: `"${clear}"` });
      await this.saveUserGraphChanges();
    });
    graphsLeft.set(this, {
      byWireId: new Map(), leftOthers: true, storingClear: clearing.catch(() => undefined),
    });
    try {
      await clearing;
    } catch (error) {
      throw new Error('clearContextGraphSubscriptions: could not store that the user left every context graph '
        + `(${error instanceof Error ? error.message : String(error)}); after a restart, a late approval of a join request `
        + 'could subscribe its graph again. Resolve the store error and clear the subscriptions again.', { cause: error });
    }
  }

  /** What the lock of a graph goes by, whichever of its two ids a request was made with. */
  joinLockKeyOfGraph(this: DKGAgent, contextGraphId: string): string {
    return this.wireIdOfGraph(contextGraphId) ?? contextGraphId;
  }

  /** The hash that a graph is known by, or undefined for an id that is not valid UTF-16, and names no graph. */
  wireIdOfGraph(this: DKGAgent, contextGraphId: string): string | undefined {
    try {
      return this.contextGraphWireId(contextGraphId);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the node can have sent a request for the graph again by itself
   * (`requestListedMemberJoin`), which it never does for a name without its
   * curator's wallet. That the wallet is one of this node's own says nothing: it can
   * have come here since. Only the approval of such a request goes by whether the
   * user has left: that of a request they sent counts in any case. An id that is
   * only a hash doesn't tell.
   */
  canHaveRepeatedJoinRequest(contextGraphId: string, wireId: string): boolean {
    return contextGraphId.toLowerCase() === wireId || deriveCuratorDidFromCgId(contextGraphId) !== null;
  }

  /** Whether the user left the graph, or wanted it, while this process ran; undefined when they did neither. */
  knownGraphLeft(this: DKGAgent, contextGraphId: string): boolean | undefined {
    const known = graphsLeft.get(this);
    const wireId = known && this.wireIdOfGraph(contextGraphId);
    return (wireId === undefined ? undefined : known?.byWireId.get(wireId)?.left) ?? (known?.leftOthers ? true : undefined);
  }

  /**
   * It is stored whether or not a request is found: its agent may not be loaded, or
   * it is just being written. Only for a write in the lane of
   * `REQUESTER_JOIN_STATE_GRAPH`, with `saveUserGraphChanges` after it.
   */
  async storeGraphLeft(this: DKGAgent, wireId: string, left: boolean): Promise<void> {
    const { lastClear, wantedSince: stored } = await readStoredWish(this.store, wireId);
    const value = left ? GRAPH_LEFT : lastClear;
    if (stored.length === 1 && stored[0] === value) return;
    // A graph that they never left, and want: the next save of the store is soon enough. Some stores save all they hold.
    if (left || stored.length > 0 || lastClear !== NEVER_CLEARED) unsaved.add(this);
    const row = {
      graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinGraphSubject(wireId), predicate: REQUESTER_JOIN_STATE_WANTED_SINCE,
    };
    await this.store.insert([{ ...row, object: `"${value}"` }]);
    for (const before of stored) {
      if (before !== value) await deleteByPatternWithoutCount(this.store, { ...row, object: `"${before}"` });
    }
  }

  /** Have on disk what must be there before anybody hears of it, also what an earlier save failed at. In the same lane. */
  private async saveUserGraphChanges(this: DKGAgent): Promise<void> {
    if (!unsaved.has(this)) return;
    await this.store.flush?.();
    unsaved.delete(this);
  }

  /**
   * What the user did last with the graph. They have left it when that is stored,
   * and when they cleared all subscriptions since they wanted it. Nobody knows for
   * a request of an earlier version, which stored nothing of this.
   */
  async readGraphWish(this: DKGAgent, contextGraphId: string): Promise<GraphWish> {
    await graphsLeft.get(this)?.storingClear; // What the user asks for after a clear must not be stored with an id from before it.
    const { lastClear, wantedSince: ofGraph } = await readStoredWish(this.store, this.wireIdOfGraph(contextGraphId));
    const known = () => this.knownGraphLeft(contextGraphId);
    return {
      wantedSince: (asking) => (known() && !asking?.isWanted() ? GRAPH_LEFT : lastClear),
      hasLeft: ({ wantedSince }) => {
        const now = known();
        if (now !== undefined) return now;
        if (ofGraph.includes(GRAPH_LEFT)) return true;
        if (ofGraph.includes(lastClear) || wantedSince === lastClear) return false;
        return wantedSince === undefined && lastClear === NEVER_CLEARED ? undefined : true;
      },
    };
  }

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
    await withRequesterJoinGraphLock(this, this.joinLockKeyOfGraph(contextGraphId), async () => {
      let isOthers = false;
      try {
        // Its own request is not read from the store: the approval has just been recorded.
        const own = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
        if (own?.origin !== 'manual') {
          const ofUser = joinRequestOfUser(await this.readRequesterJoinRequestSummaries(contextGraphId));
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
    return withRequesterJoinGraphLock(this, this.joinLockKeyOfGraph(contextGraphId), async () => {
      const state = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      // Read last: a request made by hand waits for this lock, and the user can leave the graph at any await.
      const requests = await this.readRequesterJoinRequestSummaries(contextGraphId);
      if (!isNext(requests)) return false;
      if (state?.status !== 'approved' || state.curatorPeerId === undefined) return true;
      // The recovery fetches as the agent remembered here, which can be one that is no longer listed.
      this.localApprovedAgentByCG.set(contextGraphId, agentAddress.toLowerCase());
      nudgeJoinApprovalMetadataRecovery(this, contextGraphId, state.curatorPeerId);
      return true;
    });
  }
}
