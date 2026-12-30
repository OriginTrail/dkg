// SPDX-License-Identifier: Apache-2.0

/**
 * On-demand `agents` phonebook mixin: the enable gate, the per-agent fetcher,
 * the subscribe/reconcile trigger, the public-policy read, and the fetcher's
 * agent-backed dependencies, with the lookup of a graph owner's current peers
 * and the broadcast of this node's own profile. The fetcher itself lives in
 * `sync/on-demand-agents-phonebook.ts`; re-scheduling VM recovery for graphs
 * whose curator now resolves stays with VM-reconcile scheduling.
 */

import { ethers } from 'ethers';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import {
  AGENT_DID_PREFIX,
  createOperationContext,
  deriveCuratorDidFromCgId,
  SYSTEM_CONTEXT_GRAPHS,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { isWorkspaceAgentEncryptionKeyMissingError, resolveWorkspaceAgentRecipientKeys, type PublishResult } from '@origintrail-official/dkg-publisher';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { agentProfileResendsFor, AgentProfileResends } from './p2p/agent-profile-resends.js';
import { SWM_RECIPIENT_KEY_FETCH_WAIT_MS } from './dkg-agent-constants.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH } from './profile.js';
import { resolveBooleanSwitch } from './sync/backpressure.js';
import { systemContextGraphSyncOptionsOf } from './sync/system-context-graph-policy.js';
import {
  OnDemandAgentsPhonebookFetcher,
  onDemandAgentsPhonebookFor,
  resolveOnDemandAgentsPhonebookFetch,
  type AgentsPhonebookAccessPolicy,
  type AgentsPhonebookFetchTrigger,
  type AgentsPhonebookWalletNeed,
  type OnDemandAgentsPhonebookDeps,
} from './sync/on-demand-agents-phonebook.js';
import { listedNodesOfWallet } from './sub-graph-lookup-peers.js';
import { PeerProfileFollowUp, peerProfileFollowUpFor } from './sync/peer-profile-follow-up.js';
import { connectToGraphOwner, graphOwnerPeersOf, type GraphOwnerPeers, type GraphOwnerRoutePorts } from './swm/relay-only-share-routes.js';
import { isKnownOwnerPeer, listedOwnerPeersOf, ownerOf, showsOwnerPeer } from './private-graph-owner-peer.js';
import { isApprovedJoinOwnerPeer } from './sync/approved-join-owner-peer.js';
import { privateGraphOwnerPullsOf } from './sync/private-graph-owner-pulls.js';
import type { PeerSyncSession } from './sync/peer-sync-session.js';

/** Wall-clock budget of one follow-up pull of a peer's `agents` graph. */
const PEER_PROFILE_PULL_TIMEOUT_MS = 60_000;
/** Peers of a wallet one lookup returns; the route tries them a few at a time. */
const AGENT_CURRENT_PEERS_LIMIT = 64;

function ownsWallet(local: Iterable<string>, wallet: string): boolean {
  const key = wallet.toLowerCase();
  for (const address of local) if (address.toLowerCase() === key) return true;
  return false;
}
/** Time limit for the search for a private graph's owner and the connection to it, a phonebook fetch included. */
const PRIVATE_GRAPH_OWNER_TIMEOUT_MS = 60_000;
/** What came of the search for a private graph's owner. */
export interface PrivateGraphOwnerSearch {
  /**
   * The owner's peers to pull from now. A new connection starts a sync of its own, which pulls the graph; one that was
   * there does not, nor does a sync that left the graph out because the peer had not shown yet that it is the owner's.
   */
  readonly toPullFrom: readonly string[];
  /** There is an owner to pull from, and no peer that has shown that it is the owner's could be reached. */
  readonly unreached: boolean;
}
/** Per agent: the graphs whose owner is being looked for. */
const privateGraphOwnerLookups = new WeakMap<object, Map<string, Promise<PrivateGraphOwnerSearch>>>();

/** Pulls a private graph from its owner's peers. Whether one of them gave a complete answer; also true without a peer to ask. */
async function pullPrivateGraphFrom(agent: DKGAgent, peerIds: readonly string[], contextGraphId: string): Promise<boolean> {
  const ctx = createOperationContext('sync');
  let complete = peerIds.length === 0;
  for (const peerId of peerIds) {
    try {
      if (!await agent.ensurePeerAdmittedForRecovery(peerId, ctx, 'Private graph owner')) continue;
      const pull = await agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId], { source: 'reconcile' });
      // An owner that has not taken this member in yet refuses.
      const inVain = pull.failedPeers + pull.failedPhases + pull.timedOutPhases + pull.deniedPhases + (pull.deferredBackpressure ?? 0);
      if (inVain === 0 && pull.notAsked === undefined) complete = true;
    } catch (error) {
      agent['log'].debug(ctx, `Could not pull "${contextGraphId}" from its owner ${peerId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return complete;
}

export class AgentsPhonebookMethods extends DKGAgentBase {
  /**
   * Whether this node may fetch the `agents` phonebook on demand right now:
   * running, durable sync on, and no automatic on-connect system-graph sync
   * (which already keeps the phonebook).
   */
  onDemandAgentsPhonebookEnabled(this: DKGAgent): boolean {
    return this.started === true
      && resolveBooleanSwitch(this.config.durableSyncEnabled, 'DKG_DURABLE_SYNC_ENABLED', true)
      && resolveOnDemandAgentsPhonebookFetch({
        ...systemContextGraphSyncOptionsOf(this.config),
        onDemandConfigValue: this.config.onDemandAgentsPhonebook,
        onDemandEnvValue: process.env.DKG_ON_DEMAND_AGENTS_PHONEBOOK,
      });
  }

  /** The process-local on-demand phonebook fetcher, created on first use. */
  onDemandAgentsPhonebook(this: DKGAgent): OnDemandAgentsPhonebookFetcher {
    return onDemandAgentsPhonebookFor(
      this,
      () => new OnDemandAgentsPhonebookFetcher(this.createOnDemandAgentsPhonebookDeps()),
    );
  }

  /**
   * Ask for one bounded `agents` phonebook fetch on behalf of a graph whose
   * owner the local phonebook cannot map to a peer. Synchronous and never
   * throws; `sync/on-demand-agents-phonebook.ts` owns every bound.
   */
  requestOnDemandAgentsPhonebook(
    this: DKGAgent,
    contextGraphId: string,
    trigger: AgentsPhonebookFetchTrigger,
  ): void {
    try {
      this.onDemandAgentsPhonebook().request(contextGraphId, trigger);
      // A subscription, an approved join among them: its owner is looked for at once.
      if (trigger === 'subscribe') this.graphOwnerPeers().forget(contextGraphId);
    } catch {
      // Advisory only: a narrow host without the agent runtime skips it.
    }
  }

  /**
   * Fetch the `agents` phonebook for agents a caller cannot resolve, and wait
   * for it: a private share with no key for a recipient (#2849), or with `need`
   * at `peer` a route with no current peer of an owner, or at `owner` a search
   * for the owner's node: what that fetch brings is marked. Resolves with the
   * lower-cased wallets that resolve afterwards; never throws.
   */
  async ensureAgentsInOnDemandPhonebook(
    this: DKGAgent,
    wallets: readonly string[],
    signal?: AbortSignal,
    need?: AgentsPhonebookWalletNeed,
    evenIfKnown?: boolean,
  ): Promise<ReadonlySet<string>> {
    try {
      return await this.onDemandAgentsPhonebook().ensureWallets(wallets, signal, need, evenIfKnown);
    } catch {
      return new Set();
    }
  }

  /**
   * Before an owner adds an agent to a private graph, or approves its request:
   * when this node has no verified key of the agent, looks its profile up in a
   * Core's `agents` phonebook, as for a share; an Edge keeps no phonebook. That
   * takes up to `SWM_RECIPIENT_KEY_FETCH_WAIT_MS`, so it runs before the graph's
   * admission lock is taken: the requests of others wait behind that lock. It
   * decides nothing and never throws; {@link assertRecipientKeyForAdmission} and
   * every other check run under the lock, on what is known by then.
   */
  async lookUpRecipientKeyBeforeAdmission(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
    { ofRequest = false }: { readonly ofRequest?: boolean } = {},
  ): Promise<void> {
    try {
      const wallet = ethers.getAddress(agentAddress);
      await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'manage members');
      if (ofRequest && !await this.loadPendingJoinDelegation(contextGraphId, wallet)) return;
      if ((await this.getCgMeta(contextGraphId)).accessPolicy !== 'private' && !await this.isPrivateContextGraph(contextGraphId)) return;
      const unknown = await resolveWorkspaceAgentRecipientKeys(this.store, wallet)
        // Only an unknown key is worth a look: not a store that can't answer.
        .then(() => false, isWorkspaceAgentEncryptionKeyMissingError);
      if (unknown) await this.ensureAgentsInOnDemandPhonebook([wallet], AbortSignal.timeout(SWM_RECIPIENT_KEY_FETCH_WAIT_MS));
    } catch {
      // The checks under the lock give the caller the reason.
    }
  }

  /** Throws when this node has no verified key of an agent that is to join a private graph. */
  async assertRecipientKeyForAdmission(this: DKGAgent, contextGraphId: string, agentAddress: string): Promise<void> {
    try {
      await resolveWorkspaceAgentRecipientKeys(this.store, agentAddress);
    } catch (error) {
      throw new Error(`PRIVATE_RECIPIENT_NOT_READY: ${agentAddress} needs a verified active encryption key before admission to ${contextGraphId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The peers of a graph's owner for the owner route, newest first and without
   * stale ones. An Edge keeps no `agents` phonebook, so when no peer is left
   * that is connected or has not failed lately, this fetches the owner's profile
   * from a Core's and looks the owner's peers up again. For a search for the
   * owner's node, a peer that it has asked in vain counts as none.
   */
  async lookUpGraphOwnerPeers(
    this: DKGAgent,
    contextGraphId: string,
    peers: Pick<GraphOwnerRoutePorts, 'isConnected' | 'failedRecently'>,
    signal?: AbortSignal,
    need: 'peer' | 'owner' = 'peer',
  ): Promise<readonly string[]> {
    const ownerDid = deriveCuratorDidFromCgId(contextGraphId);
    const wallet = ownerDid === null ? undefined : ownerDid.slice(AGENT_DID_PREFIX.length);
    const lookUp = async () => {
      signal?.throwIfAborted();
      if (wallet !== undefined && ownsWallet(this.localAgents.keys(), wallet)) {
        return { fromPhonebook: false, peerIds: [] };
      }
      // Structural graph IDs already identify their owner. Do not page
      // the roster only to discard it before asking for current peers.
      const peerIds = wallet === undefined
        ? (await this.resolveCuratorPeerIdsForCg(contextGraphId, { maxPeerIds: 16, signal })).peerIds
        : await this.discovery.findCurrentAgentPeerIds(wallet, {
            limit: AGENT_CURRENT_PEERS_LIMIT, signal, isLive: peers.isConnected,
          });
      signal?.throwIfAborted();
      return { fromPhonebook: wallet !== undefined, peerIds: peerIds.filter(peerId => peerId !== this.peerId) };
    };
    const owner = await lookUp();
    const noneLeft = owner.peerIds.every((peerId) => (need === 'owner' && listedOwnerPeersOf(this).wasAskedInVain(ownerOf(contextGraphId), peerId))
      || (!peers.isConnected(peerId) && peers.failedRecently(peerId)));
    if (wallet === undefined || !owner.fromPhonebook || !noneLeft) return owner.peerIds;
    await this.ensureAgentsInOnDemandPhonebook([wallet], signal, need);
    return (await lookUp()).peerIds;
  }

  /** The memory of graph owners' peers, the same one shares use. */
  graphOwnerPeers(this: DKGAgent): GraphOwnerPeers {
    return graphOwnerPeersOf(this, (contextGraphId, signal) => this.lookUpGraphOwnerPeers(
      contextGraphId, this.graphOwnerConnectionPortsV1(), signal,
    ));
  }

  /** Whether the peer approved this node's join as the graph's owner; see `isApprovedJoinOwnerPeer`. */
  async approvedJoinAsOwner(
    this: DKGAgent,
    contextGraphId: string,
    ownerAddress: string,
    remotePeerId: string,
  ): Promise<boolean> {
    return isApprovedJoinOwnerPeer(this, {
      contextGraphId,
      ownerAddress,
      remotePeerId,
      readApprovedAgent: () => this.localApprovedAgentByCG.get(contextGraphId),
      readMetadataRevision: () => this.contextGraphMetaProjection
        .readContextGraphAuthorityFactsRevision(contextGraphId),
      timeoutMs: chainAuthorityReadBudgetsOf(this).requestTimeoutMs,
    });
  }

  /**
   * Connect to a private graph's owner, the only peer its shared memory is
   * pulled from. The approval of a join request tells a member's Edge which peer
   * that is. A member who was on the list from the start may have no such
   * approval: its node sends a request by itself only for a registered graph,
   * and only when the owner's node supports the proof that goes with it. So the
   * node asks the phonebook for the owner's peer. It takes only a peer that has
   * shown that it is the owner's (`private-graph-owner-peer.ts`), and goes on to
   * the next one otherwise; an owner's node that can't show it is not found
   * here. Nothing happens while the peer that approved this node's join is
   * connected, on the owner's own node, and for a graph with pinned providers.
   * Calls for one graph share one lookup.
   *
   * Never throws.
   */
  connectPrivateGraphOwner(this: DKGAgent, contextGraphId: string): Promise<PrivateGraphOwnerSearch> {
    const lookups = privateGraphOwnerLookups.get(this) ?? new Map<string, Promise<PrivateGraphOwnerSearch>>();
    privateGraphOwnerLookups.set(this, lookups);
    const running = lookups.get(contextGraphId);
    if (running) return running;
    const lookup = (async (): Promise<PrivateGraphOwnerSearch> => {
      const owner = deriveCuratorDidFromCgId(contextGraphId)?.slice(AGENT_DID_PREFIX.length);
      if (
        owner === undefined
        || this.resolveRfc64CompleteSwmProviderPeerIdsV1(contextGraphId).length > 0
        || !(await this.isPrivateContextGraph(contextGraphId))
      ) return { toPullFrom: [], unreached: false };
      const ports = this.graphOwnerConnectionPortsV1();
      const member = this.localApprovedAgentByCG.get(contextGraphId);
      const approver = member && (await this.readRequesterJoinRequestState(contextGraphId, member))?.curatorPeerId;
      if (approver && ports.isConnected(approver) && await this.approvedJoinAsOwner(contextGraphId, owner, approver)) {
        return { toPullFrom: [], unreached: false };
      }
      const listed = listedOwnerPeersOf(this);
      const wallet = ownerOf(contextGraphId);
      /** The peers that the search has connected, with what was remembered of each: showing it ends that. */
      const dialled = new Map<string, Awaited<ReturnType<typeof listed.get>>>();
      const owners = await connectToGraphOwner({
        ...ports,
        ownerPeerIds: (_id, signal) => this.graphOwnerPeers().lookUp(
          contextGraphId, signal, (id, until) => this.lookUpGraphOwnerPeers(id, ports, until, 'owner'),
        ),
        inConnectOrder: (peerIds) => listed.inAskOrder(wallet, ports.inConnectOrder(peerIds)),
        connect: async (peerId, signal) => {
          if (!ports.isConnected(peerId)) dialled.set(peerId, await listed.get(wallet, peerId).catch(() => undefined));
          return await ports.connect(peerId, signal)
            && await this.waitForSyncProtocol({ toString: () => peerId }, signal);
        },
        wasAskedInVain: (peerId) => listed.wasAskedInVain(wallet, peerId),
        isOwnersNode: async (peerId, signal) => {
          if (listed.wasAskedLately(wallet, peerId)) return isKnownOwnerPeer(this, contextGraphId, peerId);
          const isOwners = await showsOwnerPeer(this, contextGraphId, peerId, signal);
          // A question that the end of the search cut short was not in vain.
          if (!isOwners && !signal.aborted) listed.askedInVain(wallet, peerId);
          return isOwners;
        },
      }, contextGraphId, { timeoutMs: PRIVATE_GRAPH_OWNER_TIMEOUT_MS });
      return {
        toPullFrom: owners.filter((peerId) => !dialled.has(peerId) || dialled.get(peerId)?.passedOver === true),
        unreached: owners.length === 0,
      };
    })().catch(() => ({ toPullFrom: [], unreached: true })).finally(() => lookups.delete(contextGraphId));
    lookups.set(contextGraphId, lookup);
    return lookup;
  }

  /**
   * Whether a sync with the peer, which is listed for the graph's owner, is to
   * leave the graph out; see {@link ListedOwnerPeers}. The graph then waits for
   * a pull of its own.
   */
  async leavesOutListedOwnerPeer(this: DKGAgent, contextGraphId: string, peerId: string): Promise<boolean> {
    const listed = listedOwnerPeersOf(this);
    if (!await listed.isLeftOut(ownerOf(contextGraphId), peerId).catch(() => true)) return false;
    if (await isKnownOwnerPeer(this, contextGraphId, peerId).catch(() => false)) return false;
    const entry = await listed.get(ownerOf(contextGraphId), peerId).catch(() => undefined);
    if (entry !== undefined) entry.passedOver = true;
    if (this.subscribedContextGraphs.get(contextGraphId)?.subscribed === true) void this.pullFromPrivateGraphOwnerIfDue(contextGraphId, false);
    return true;
  }

  /** The user names the peer to pull the graph from: if it is listed for the graph's owner, it no longer has to show it. */
  async takeNamedOwnerPeer(this: DKGAgent, contextGraphId: string, peerId: string): Promise<void> {
    await listedOwnerPeersOf(this).forget(ownerOf(contextGraphId), peerId);
  }

  /**
   * For a background pass over a private graph: when this node does not know a
   * peer of the graph's owner, look for the owner, connect to it, and pull the
   * graph from an owner that was connected already; a connection made here
   * brings a sync of its own, once the peer has shown that it is the owner's.
   * That stays due while the owner is not reached, also when it becomes known
   * some other way. One look-up per graph and pause, however many peers the
   * passes go through; a new subscription ends the pause. Never throws.
   */
  async pullFromPrivateGraphOwnerIfDue(this: DKGAgent, contextGraphId: string, ownerIsKnown: boolean): Promise<void> {
    const pulls = privateGraphOwnerPullsOf(this);
    if (!ownerIsKnown) pulls.markDue(contextGraphId);
    if (!pulls.isDue(contextGraphId)) return;
    if (privateGraphOwnerLookups.get(this)?.has(contextGraphId) || this.graphOwnerPeers().lookedUpLately(contextGraphId)) return;
    await pulls.request(contextGraphId, {
      search: async (graphId) => {
        // Its turn may have come late: after this node stopped, or left the graph.
        if (this.node.stopSignal?.aborted) return undefined;
        if (this.subscribedContextGraphs.get(graphId)?.subscribed !== true) return [];
        const { toPullFrom, unreached } = await this.connectPrivateGraphOwner(graphId);
        return unreached ? undefined : toPullFrom;
      },
      pull: (peerIds, graphId) => pullPrivateGraphFrom(this, peerIds, graphId),
    });
  }

  /**
   * Broadcast this node's profile. A broadcast no admitted peer got is sent
   * again, a bounded number of times, until one does or a newer profile takes
   * over (`p2p/agent-profile-resends.ts`). Never throws for a lack of peers.
   */
  async broadcastAgentProfile(this: DKGAgent, result: PublishResult, ctx: OperationContext): Promise<void> {
    const send = () => this.broadcastPublish(AGENT_REGISTRY_CONTEXT_GRAPH, result, ctx);
    const resends = agentProfileResendsFor(this, () => new AgentProfileResends({
      isRunning: () => this.started === true,
      isAdmitted: (peerId) => this.networkAdmissionCoordinator.isAcceptedPeer(peerId),
      logInfo: (message) => this.log.info(ctx, message),
      logWarn: (message) => this.log.warn(ctx, message),
    }));
    resends.track(await send(), send);
  }

  /**
   * Read-only public-policy check for the phonebook trigger. A wrong answer
   * costs at most one bounded fetch or one skipped fetch that the next trigger
   * corrects, so the finalized authority projection may answer, else one
   * bounded current-state read.
   */
  async readAgentsPhonebookAccessPolicy(
    this: DKGAgent,
    contextGraphId: string,
    signal: AbortSignal,
  ): Promise<AgentsPhonebookAccessPolicy> {
    const { requestTimeoutMs, coldResolutionTimeoutMs } = chainAuthorityReadBudgetsOf(this);
    try {
      const authority = await this.resolveRegisteredContextGraphAuthority(contextGraphId, {
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(coldResolutionTimeoutMs + requestTimeoutMs),
        ]),
        registrationTimeoutMs: coldResolutionTimeoutMs,
        authorityReadMode: 'finalized-index-or-live',
        freshness: 'bounded',
      });
      if (authority.kind === 'public') return 'public';
      return authority.kind === 'unavailable' ? 'unknown' : 'not-public';
    } catch {
      return 'unknown';
    }
  }

  /**
   * The connect-time pass has just pulled the `agents` graph from `peerId`:
   * while that peer's own profile is still missing, pull the graph from it
   * again shortly after (`sync/peer-profile-follow-up.ts`). Never throws.
   */
  followUpPeerAgentProfile(this: DKGAgent, peerId: string, session: PeerSyncSession): void {
    const followUp = peerProfileFollowUpFor(session, () => new PeerProfileFollowUp({
      hasProfile: async (peer, signal) => (await this.discovery.findAgentByPeerId(peer, { signal })) !== null,
      isConnected: (peer) => this.node.isStarted
        && this.node.libp2p.getConnections().some((connection) => connection.remotePeer.toString() === peer),
      pullAgents: async (peer, signal) => {
        await this.syncFromPeerDetailed(peer, [SYSTEM_CONTEXT_GRAPHS.AGENTS], undefined, undefined, undefined, {
          signal,
          totalTimeoutMs: PEER_PROFILE_PULL_TIMEOUT_MS,
          stopOnBackoffWorthyFailure: true,
          source: 'catchup-background',
        });
      },
      logInfo: (message) => this.log.info(createOperationContext('sync'), message),
    }));
    void followUp.observePull(peerId);
  }

  createOnDemandAgentsPhonebookDeps(this: DKGAgent): OnDemandAgentsPhonebookDeps {
    const ctx = createOperationContext('sync');
    return {
      isEnabled: () => this.onDemandAgentsPhonebookEnabled(),
      remoteCuratorWallet: (contextGraphId) => {
        const curatorDid = deriveCuratorDidFromCgId(contextGraphId);
        if (curatorDid === null) return null;
        const wallet = curatorDid.slice(AGENT_DID_PREFIX.length);
        return ownsWallet(this.localAgents.keys(), wallet) ? null : wallet;
      },
      isActiveSubscription: (contextGraphId) => {
        const subscription = this.subscribedContextGraphs.get(contextGraphId);
        return subscription?.subscribed === true || subscription?.coreHosted === true;
      },
      whileFetching: (findsOwner, fetch) => listedOwnerPeersOf(this).whileFetching(() => this.discovery.findAgents(), findsOwner, fetch),
      phonebookHasWallet: async (wallet, signal, need) => {
        const ports = this.graphOwnerRoutePortsV1();
        const isUsedUp = (peerId: string) => need === 'owner' && listedOwnerPeersOf(this).wasAskedInVain(wallet.toLowerCase(), peerId);
        const route = {
          isConnected: (peerId: string) => !isUsedUp(peerId) && ports.isConnected(peerId),
          failedRecently: (peerId: string) => isUsedUp(peerId) || ports.failedRecently(peerId),
        };
        const peerIds = await this.discovery.findCurrentAgentPeerIds(wallet, { limit: AGENT_CURRENT_PEERS_LIMIT, signal, isLive: route.isConnected });
        // This node's own entry is no peer: another node of one of its wallets may still be unknown.
        return peerIds.some((peerId) => peerId !== this.peerId && (route.isConnected(peerId) || !route.failedRecently(peerId)));
      },
      listedPeers: (wallet, signal) => listedNodesOfWallet(this, wallet, signal),
      // The same resolution a private share runs: a verified, unrevoked key.
      recipientKeyKnown: async (wallet) => {
        try {
          return (await resolveWorkspaceAgentRecipientKeys(this.store, wallet)).length > 0;
        } catch {
          return false;
        }
      },
      readAccessPolicy: (contextGraphId, signal) => (
        this.readAgentsPhonebookAccessPolicy(contextGraphId, signal)
      ),
      listConnectedPeers: () => {
        const peers = new Map<string, { peerId: string; core: boolean }>();
        for (const connection of this.node.libp2p.getConnections()) {
          const peerId = connection.remotePeer.toString();
          if (peerId === this.peerId || peers.has(peerId)) continue;
          peers.set(peerId, { peerId, core: this.peerCapabilityRegistry?.supportsCore(peerId) === true });
        }
        return [...peers.values()];
      },
      // Network admission first (#2740): a peer of another DKG network, or
      // one that failed the identity proof, never feeds the phonebook.
      preparePeer: async (peerId, signal) => (
        await this.ensurePeerAdmittedForRecovery(peerId, ctx, 'Agents phonebook peer', signal)
        && await this.waitForSyncProtocol({ toString: () => peerId }, signal)
      ),
      // A caller signal and wall-clock budget select the row-paged legacy
      // durable lane, which is the right lane for the large `agents` graph.
      syncAgentsFromPeer: async (peerId, { signal, totalTimeoutMs }) => {
        const result = await this.syncFromPeerDetailed(
          peerId,
          [SYSTEM_CONTEXT_GRAPHS.AGENTS],
          undefined,
          undefined,
          undefined,
          {
            signal,
            totalTimeoutMs,
            stopOnBackoffWorthyFailure: true,
            source: 'catchup-background',
          },
        );
        return {
          fetchedTriples: result.fetchedDataTriples + result.fetchedMetaTriples,
          insertedTriples: result.insertedTriples,
          complete: result.complete,
          deferred: (result.deferredBackpressure ?? 0) > 0,
        };
      },
      onCuratorsResolved: (contextGraphIds) => {
        this.scheduleVmRecoveryForResolvedCurators(contextGraphIds);
      },
      logInfo: (message) => this.log.info(ctx, message),
      logDebug: (message) => this.log.debug(ctx, message),
    };
  }
}
