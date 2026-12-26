// SPDX-License-Identifier: Apache-2.0

/**
 * Agent side of `listed-member-join.ts` and `curator-node-proof.ts` (#2862):
 * answers the proof questions for this node's own graphs, and joins the
 * private graphs this node subscribed to while the chain lists its agents.
 */

import { deriveCuratorDidFromCgId, AGENT_DID_PREFIX, createOperationContext } from '@origintrail-official/dkg-core';
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite } from '@origintrail-official/dkg-chain';
import { OwnerTieCheckBudget } from './core-hosted-owner-peer-tie.js';
import { dialCurator } from './curator-peer-connection.js';
import {
  createCuratorNodeProofHandler,
  curatorNodeProofQuestion,
  decodeCuratorNodeProofResponse,
  encodeCuratorNodeProofRequest,
  verifiesCuratorNodeProof,
  CURATOR_NODE_PROOF_MAX_REQUEST_BYTES,
  CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES,
  PROTOCOL_CURATOR_NODE_PROOF,
} from './curator-node-proof.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { ContextGraphSyncMode } from './dkg-agent-types.js';
import type { DKGAgent } from './dkg-agent.js';
import { nudgeJoinApprovalMetadataRecovery } from './join-approval-metadata-refetch.js';
import { ListedMemberJoiner, type ListedMemberResolution } from './listed-member-join.js';
import { listedOwnerPeersOf, ownerOf } from './private-graph-owner-peer.js';
import {
  requesterJoinStateSubject, REQUESTER_JOIN_STATE_GRAPH, REQUESTER_JOIN_STATE_STATUS, type RequesterJoinRequestState,
} from './requester-join-state-record.js';

/**
 * Peers of the curator's wallet read from the `agents` directory. Anyone can
 * write a profile there, so several of them may be false.
 */
const MAX_DIRECTORY_PEERS = 48;
/** Of those that are not connected, how many one attempt dials, at the same time. The next one goes on after them. */
const MAX_DIALED_PEERS = 3;
/** Connected peers asked per attempt, of the directory and of the others each; the next attempt starts after them. */
const MAX_CONNECTED_PEERS = 8;
/** One dial, with every address found for the peer; as long as a reconnect to a curator may take. */
const DIAL_TIMEOUT_MS = 25_000;
const PROOF_ASK_TIMEOUT_MS = 10_000;
/** How long an attempt waits for a directory fetch; the fetch itself goes on. */
const DIRECTORY_WAIT_MS = 30_000;
/** Agents whose join requests one query reads. */
const LOCAL_JOIN_REQUEST_READ_BATCH = 200;
/** Questions answered per minute, for one peer and in all: each costs a signature. */
const PROOF_ANSWERS_PER_PEER_PER_MINUTE = 30;
const PROOF_ANSWERS_PER_MINUTE = 600;

interface ListedMemberJoinState {
  joiner?: ListedMemberJoiner;
  /** Subscribed while the joiner was not running; a restart restores subscriptions early. */
  readonly early: Set<string>;
}

const states = new WeakMap<object, ListedMemberJoinState>();

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function stateOf(agent: object): ListedMemberJoinState {
  let state = states.get(agent);
  if (state === undefined) {
    state = { early: new Set() };
    states.set(agent, state);
  }
  return state;
}

/** The part of `items` that attempt number `attempt` takes, so that later attempts reach all of them. */
function turnOf<T>(items: readonly T[], size: number, attempt: number): T[] {
  const start = items.length <= size ? 0 : (attempt * size) % items.length;
  return [...items.slice(start), ...items.slice(0, start)].slice(0, size);
}

/** The lower-cased wallet a `<wallet>/<name>` id names, else undefined. */
function walletOfContextGraphId(contextGraphId: string): string | undefined {
  return deriveCuratorDidFromCgId(contextGraphId)?.slice(AGENT_DID_PREFIX.length).toLowerCase();
}

export class ListedMemberJoinMethods extends DKGAgentBase {
  /** Answer proof questions and start joining, for this node's lifetime. Idempotent. */
  startListedMemberJoin(this: DKGAgent, lifetimeSignal: AbortSignal): void {
    const state = stateOf(this);
    if (state.joiner !== undefined) return;
    const budget = new OwnerTieCheckBudget({
      perSender: PROOF_ANSWERS_PER_PEER_PER_MINUTE,
      perMinute: PROOF_ANSWERS_PER_MINUTE,
    });
    this.router.register(
      PROTOCOL_CURATOR_NODE_PROOF,
      createCuratorNodeProofHandler({
        deploymentId: () => this.chain.deploymentId,
        peerId: () => this.peerId,
        ownWalletGraphs: () => this.contextGraphsOfLocalWallets(),
        curatorSigner: (contextGraphId) => this.curatorProofSigner(contextGraphId),
        allow: (peerId) => budget.allow(peerId),
      }),
      { maxReadBytes: CURATOR_NODE_PROOF_MAX_REQUEST_BYTES },
    );
    const ctx = createOperationContext('sync');
    const joiner = new ListedMemberJoiner({
      isWaiting: (contextGraphId) => this.awaitsSubscribedMetadata(contextGraphId),
      resolveListing: (contextGraphId, signal) => this.resolveMemberListing(contextGraphId, signal),
      hasConfirmedMetadata: (contextGraphId, signal) => this.hasConfirmedMetaState(contextGraphId, { signal }),
      joinRequests: async (contextGraphId) => (
        (await this.readLocalJoinRequests(contextGraphId))
          .map(({ agentAddress, state: { status } }) => ({ agentAddress, status }))
      ),
      resumeApproval: (contextGraphId, agentAddress) => this.resumeListedMemberApproval(contextGraphId, agentAddress),
      curatorPeerCandidates: (contextGraphId, attempt, signal) => (
        this.curatorPeerCandidates(contextGraphId, attempt, signal)
      ),
      provesCuratorNode: (peerId, contextGraphId, signal) => (
        this.askForCuratorNodeProof(peerId, contextGraphId, signal)
      ),
      join: (contextGraphId, agentAddress, curatorPeerId) => (
        this.sendListedMemberJoin(contextGraphId, agentAddress, curatorPeerId)
      ),
      log: {
        info: (message) => this.log.info(ctx, message),
        debug: (message) => this.log.debug(ctx, message),
      },
    }, lifetimeSignal);
    state.joiner = joiner;
    lifetimeSignal.addEventListener('abort', () => {
      if (state.joiner === joiner) state.joiner = undefined;
    }, { once: true });
    const early = [...state.early];
    state.early.clear();
    for (const contextGraphId of early) joiner.request(contextGraphId);
  }

  /** The graph has just been subscribed. O(1); the checks run detached. */
  requestListedMemberJoin(this: DKGAgent, contextGraphId: string): void {
    const wallet = walletOfContextGraphId(contextGraphId);
    if (wallet === undefined || this.localAgentKeyOf(wallet) !== undefined) return;
    const state = stateOf(this);
    if (state.joiner === undefined) state.early.add(contextGraphId);
    else state.joiner.request(contextGraphId);
  }

  /** Whether the graph is subscribed and its metadata has not arrived. */
  awaitsSubscribedMetadata(this: DKGAgent, contextGraphId: string): boolean {
    const row = this.subscribedContextGraphs.get(contextGraphId);
    return row?.subscribed === true && (row.metaSynced !== true || row.pendingMeta === true);
  }

  /** This node's join requests for the graph, one at most for each local agent, in any state. */
  async readLocalJoinRequests(
    this: DKGAgent,
    contextGraphId: string,
  ): Promise<Array<{ agentAddress: string; state: RequesterJoinRequestState }>> {
    const bySubject = new Map([...this.localAgents.keys()].map((agentAddress) => (
      [requesterJoinStateSubject(contextGraphId, agentAddress), agentAddress]
    )));
    const subjects = [...bySubject.keys()];
    const requests: Array<{ agentAddress: string; state: RequesterJoinRequestState }> = [];
    for (let start = 0; start < subjects.length; start += LOCAL_JOIN_REQUEST_READ_BATCH) {
      const batch = subjects.slice(start, start + LOCAL_JOIN_REQUEST_READ_BATCH);
      const result = await this.store.query(
        `SELECT ?request WHERE {
          VALUES ?request { ${batch.map((subject) => `<${subject}>`).join(' ')} }
          GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { ?request <${REQUESTER_JOIN_STATE_STATUS}> ?status . }
        }`,
      );
      if (result.type !== 'bindings') continue;
      for (const row of result.bindings) {
        const agentAddress = bySubject.get(row['request'] ?? '');
        if (agentAddress === undefined) continue;
        const state = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
        if (state !== null) requests.push({ agentAddress, state });
      }
    }
    return requests;
  }

  /** The key `localAgents` holds this wallet under, or undefined when it is not a local agent. */
  localAgentKeyOf(this: DKGAgent, wallet: string): string | undefined {
    const wanted = wallet.toLowerCase();
    if (this.localAgents.has(wanted)) return wanted;
    for (const address of this.localAgents.keys()) {
      if (address.toLowerCase() === wanted) return address;
    }
    return undefined;
  }

  /** The graphs held here whose id names a wallet with a key on this node. */
  contextGraphsOfLocalWallets(this: DKGAgent): string[] {
    const wallets = new Set<string>();
    for (const [address, agent] of this.localAgents) {
      if (agent.privateKey) wallets.add(address.toLowerCase());
    }
    if (wallets.size === 0) return [];
    return [...this.subscribedContextGraphs.keys()].filter((contextGraphId) => {
      const wallet = walletOfContextGraphId(contextGraphId);
      return wallet !== undefined && wallets.has(wallet);
    });
  }

  /** The key to prove this node with: the id's wallet, while it is also the recorded curator. */
  async curatorProofSigner(
    this: DKGAgent,
    contextGraphId: string,
  ): Promise<{ address: string; privateKey: string } | null> {
    const wallet = walletOfContextGraphId(contextGraphId);
    const address = wallet === undefined ? undefined : this.localAgentKeyOf(wallet);
    const privateKey = address === undefined ? undefined : this.localAgents.get(address)?.privateKey;
    if (address === undefined || !privateKey) return null;
    // The same owner a join request is judged by.
    const owner = await this.getContextGraphOwner(contextGraphId);
    return owner?.toLowerCase() === `${AGENT_DID_PREFIX}${wallet}`.toLowerCase() ? { address, privateKey } : null;
  }

  /** The graph's finalized chain record against the agents whose key this node holds. */
  async resolveMemberListing(
    this: DKGAgent,
    contextGraphId: string,
    signal: AbortSignal,
  ): Promise<ListedMemberResolution> {
    // Admission and the chain observer record the id. Without one, or for a
    // graph known to be public, the chain is not read.
    const onChainId = this.subscribedContextGraphs.get(contextGraphId)?.onChainId;
    if (onChainId === undefined) return { kind: 'not-yet', reason: 'this node has not seen its registration' };
    if (this.onChainAccessPolicyCache.get(onChainId) === 0) return { kind: 'not-applicable' };
    const authority = await withRpcUsageSite(
      CG_AUTH_RPC_SITES.listedMemberJoin,
      () => this.readRfc64RegisteredAuthoritySnapshotV1(contextGraphId, signal),
    );
    if (authority === null) return { kind: 'not-yet', reason: 'its chain record is not readable here' };
    const { snapshot, expectedNameHash } = authority;
    if (!snapshot.active || snapshot.nameHash !== expectedNameHash) {
      return { kind: 'not-yet', reason: 'its chain record is not active under this id' };
    }
    if (snapshot.accessPolicy !== 1) return { kind: 'not-applicable' };
    // After a transfer the id still names the wallet that created the graph.
    if (snapshot.ownershipEra !== '0') {
      return {
        kind: 'not-applicable',
        notice: `Private context graph "${contextGraphId}" has changed owner, so its id no longer names its curator. `
          + 'Join it with "dkg context-graph request-join" and the peer id of the curator\'s node',
      };
    }
    const listed = new Set(snapshot.participantAgents.map((address) => address.toLowerCase()));
    const agents = [...this.localAgents]
      .filter(([address, agent]) => Boolean(agent.privateKey) && listed.has(address.toLowerCase()))
      .map(([address]) => address);
    // An agent the user already picked for this graph goes first, then the default one.
    const picked = [this.localApprovedAgentByCG.get(contextGraphId), this.defaultAgentAddress]
      .map((address) => address?.toLowerCase());
    const rank = (address: string) => {
      const index = picked.indexOf(address.toLowerCase());
      return index === -1 ? picked.length : index;
    };
    const [first, ...others] = agents.sort((a, b) => rank(a) - rank(b));
    return first === undefined
      ? { kind: 'not-yet', unlisted: true, reason: 'its member list names no agent whose key this node holds' }
      : { kind: 'listed', agents: [first, ...others] };
  }

  /**
   * Peers that may be the curator's, the cheapest to ask first: connected ones
   * that the local directory names, other connected ones that speak the
   * protocol, then the directory's others, which are dialled first. An Edge
   * keeps no directory of its own, so one bounded fetch follows and what it
   * adds comes last. Each attempt takes its turn of every group.
   */
  async *curatorPeerCandidates(
    this: DKGAgent,
    contextGraphId: string,
    attempt: number,
    signal: AbortSignal,
  ): AsyncGenerator<string> {
    const wallet = walletOfContextGraphId(contextGraphId);
    if (wallet === undefined) return;
    const connectedPeers = () => new Set(this.node.libp2p.getPeers().map((peer) => peer.toString()));
    const directoryPeers = async () => {
      const connected = connectedPeers();
      const peerIds = await this.discovery.findCurrentAgentPeerIds(wallet, {
        limit: MAX_DIRECTORY_PEERS, signal, isLive: (peerId) => connected.has(peerId),
      }).catch(() => [] as string[]);
      return peerIds.filter((peerId) => peerId !== this.peerId
        && this.networkAdmissionCoordinator?.isRejectedPeer(peerId) !== true);
    };
    const askable = async (peerIds: Iterable<string>, unless: boolean | undefined) => {
      const peers: string[] = [];
      for (const peerId of peerIds) {
        const speaks = await this.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF);
        if (speaks === true || speaks === unless) peers.push(peerId);
      }
      return turnOf(peers, MAX_CONNECTED_PEERS, attempt);
    };
    const dialed = async (peerIds: readonly string[]) => {
      const turn = turnOf(peerIds, MAX_DIALED_PEERS, attempt);
      const reached = await Promise.all(turn.map((peerId) => this.dialCuratorCandidate(peerId, signal)));
      return turn.filter((_peerId, index) => reached[index]);
    };

    const named = await directoryPeers();
    const connected = connectedPeers();
    // A named peer that has not told its protocols yet is asked all the same.
    yield* await askable(named.filter((peerId) => connected.has(peerId)), undefined);
    const known = new Set(named);
    yield* await askable(this.contextGraphNameResolutionPeers().filter((peerId) => !known.has(peerId)), true);
    yield* await dialed(named.filter((peerId) => !connected.has(peerId)));

    await this.ensureAgentsInOnDemandPhonebook(
      [wallet], AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_WAIT_MS)]), 'owner',
    );
    signal.throwIfAborted();
    const added = (await directoryPeers()).filter((peerId) => !known.has(peerId));
    const connectedNow = connectedPeers();
    yield* await askable(added.filter((peerId) => connectedNow.has(peerId)), undefined);
    yield* await dialed(added.filter((peerId) => !connectedNow.has(peerId)));
  }

  /**
   * Connect to a peer the directory names, with the dial a join by hand uses.
   * The proof question alone gives a peer that has to be looked up too little
   * time. A peer out of reach is not an error, and nobody asked for it by name.
   */
  async dialCuratorCandidate(this: DKGAgent, peerId: string, signal: AbortSignal): Promise<boolean> {
    const ctx = createOperationContext('sync');
    try {
      return await dialCurator(
        { node: this.node, peerResolver: this.peerResolver, log: this.log },
        peerId, AbortSignal.any([signal, AbortSignal.timeout(DIAL_TIMEOUT_MS)]), ctx, undefined,
      );
    } catch (error: unknown) {
      signal.throwIfAborted();
      this.log.debug(ctx, `Dial of ${peerId.slice(-8)} for a curator node proof failed: ${reasonOf(error)}`);
      return false;
    }
  }

  /** One proof question. An old or unreachable peer is not an error. */
  async askForCuratorNodeProof(
    this: DKGAgent,
    peerId: string,
    contextGraphId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deploymentId = this.chain.deploymentId;
    const curatorAddress = walletOfContextGraphId(contextGraphId);
    if (!deploymentId || curatorAddress === undefined) return false;
    try {
      const response = await this.router.send(
        peerId,
        PROTOCOL_CURATOR_NODE_PROOF,
        encodeCuratorNodeProofRequest(curatorNodeProofQuestion({
          deploymentId, contextGraphId, askingPeerId: this.peerId, askedPeerId: peerId,
        })),
        { timeoutMs: PROOF_ASK_TIMEOUT_MS, signal, maxReadBytes: CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES },
      );
      const proof = decodeCuratorNodeProofResponse(response);
      const isOwners = proof !== null && verifiesCuratorNodeProof(proof, { deploymentId, contextGraphId, peerId, curatorAddress });
      if (isOwners) await listedOwnerPeersOf(this).forget(ownerOf(contextGraphId), peerId);
      return isOwners;
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      this.log.debug(
        createOperationContext('sync'),
        `Curator node proof from ${peerId.slice(-8)} failed: ${reasonOf(error)}`,
      );
      return false;
    }
  }

  /** The ordinary join request, to a peer that has proved it is the curator's. */
  async sendListedMemberJoin(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    curatorPeerId: string,
  ): Promise<{ accepted: true } | { accepted: false; reason: string }> {
    let previousIntent = this.localApprovedAgentByCG.get(contextGraphId);
    let reason: string;
    try {
      // As the request-join route does: no request before this node's profile is out.
      await this.ensureProfilePublished();
      if (!this.awaitsSubscribedMetadata(contextGraphId)) return { accepted: false, reason: 'the graph no longer waits for it' };
      previousIntent = this.localApprovedAgentByCG.get(contextGraphId);
      const delegation = await this.signJoinRequest(contextGraphId, agentAddress);
      const result = await this.forwardJoinRequest(
        contextGraphId, delegation, this.localAgents.get(agentAddress)?.name, curatorPeerId, { automatic: true },
      );
      if (result.delivered > 0 || result.queued === true || result.alreadyMember === true) return { accepted: true };
      reason = result.refusal ?? result.errors[0] ?? 'no reason given';
    } catch (error: unknown) {
      reason = reasonOf(error);
    }
    // Signing recorded the agent as this graph's; without a request the earlier choice stands.
    if (this.localApprovedAgentByCG.get(contextGraphId) === agentAddress.toLowerCase()) {
      if (previousIntent === undefined) this.localApprovedAgentByCG.delete(contextGraphId);
      else this.localApprovedAgentByCG.set(contextGraphId, previousIntent);
    }
    return { accepted: false, reason };
  }

  /**
   * Fetch the metadata of a graph whose curator approved this agent. An
   * approval of an on-demand subscription is not restored after a restart, so
   * a new subscription goes on from the request state.
   */
  async resumeListedMemberApproval(this: DKGAgent, contextGraphId: string, agentAddress: string): Promise<void> {
    const state = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
    if (state?.status !== 'approved' || state.curatorPeerId === undefined) return;
    if (!this.localApprovedAgentByCG.has(contextGraphId)) {
      this.localApprovedAgentByCG.set(contextGraphId, agentAddress.toLowerCase());
    }
    nudgeJoinApprovalMetadataRecovery(this, contextGraphId, state.curatorPeerId);
  }

  /**
   * How an approval may change the graph's subscription. The user asked for
   * the join of a request sent by hand, which therefore subscribes the graph
   * for good. A request the node sent by itself keeps what the user chose:
   * the subscription's mode, or that there is none any more (`withdrawn`).
   */
  async approvedJoinSubscription(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): Promise<{ syncMode(): ContextGraphSyncMode; withdrawn(): boolean }> {
    const automatic = (await this.readRequesterJoinRequestState(contextGraphId, agentAddress))?.automatic === true;
    const row = () => this.subscribedContextGraphs.get(contextGraphId);
    return {
      syncMode: () => (automatic ? row()?.syncMode ?? 'always-on' : 'always-on'),
      withdrawn: () => automatic && row()?.subscribed !== true,
    };
  }
}
