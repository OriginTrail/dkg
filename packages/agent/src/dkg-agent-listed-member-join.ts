// SPDX-License-Identifier: Apache-2.0

/**
 * Agent side of `listed-member-join.ts` and `curator-node-proof.ts` (#2862):
 * answers the proof questions for this node's own graphs, and joins the
 * private graphs this node subscribed to while the chain lists its agents.
 */

import { deriveCuratorDidFromCgId, AGENT_DID_PREFIX, createOperationContext } from '@origintrail-official/dkg-core';
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite } from '@origintrail-official/dkg-chain';
import { OwnerTieCheckBudget } from './core-hosted-owner-peer-tie.js';
import { connectedPeersCoresFirst } from './connected-peers.js';
import { curatorPeerCandidates, type CuratorPeerDiscovery } from './curator-peer-candidates.js';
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
import type { DKGAgent } from './dkg-agent.js';
import { nudgeJoinApprovalMetadataRecovery } from './join-approval-metadata-refetch.js';
import { ListedMemberJoiner, type ListedMemberJoinResult, type ListedMemberResolution } from './listed-member-join.js';
import { withRequesterJoinGraphLock } from './requester-join-locks.js';
import { joinRequestOfUser, type IsNextJoinRequest } from './requester-join-state-record.js';

/**
 * Peers of the curator's wallet read from the `agents` directory. Anyone can
 * write a profile there, so several of them may be false.
 */
const MAX_DIRECTORY_PEERS = 48;
/** One dial, with every address found for the peer; as long as a reconnect to a curator may take. */
const DIAL_TIMEOUT_MS = 25_000;
const PROOF_ASK_TIMEOUT_MS = 10_000;
/** How long an attempt waits for a directory fetch; the fetch itself goes on. */
const DIRECTORY_WAIT_MS = 30_000;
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
      joinRequests: (contextGraphId) => (
        this.readRequesterJoinRequestSummaries(contextGraphId, [...this.localAgents.keys()])
      ),
      resumeApproval: (contextGraphId, agentAddress, isNext) => (
        this.resumeListedMemberApproval(contextGraphId, agentAddress, isNext)
      ),
      curatorPeerCandidates: (contextGraphId, attempt, signal) => (
        curatorPeerCandidates(this.curatorPeerDiscovery(contextGraphId), attempt, signal)
      ),
      provesCuratorNode: (peerId, contextGraphId, signal) => (
        this.askForCuratorNodeProof(peerId, contextGraphId, signal)
      ),
      join: (contextGraphId, agentAddress, curatorPeerId, isNext, isWanted) => (
        this.sendListedMemberJoin(contextGraphId, agentAddress, curatorPeerId, isNext, isWanted)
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

  /** The graph has just been subscribed. Nothing is read here; the checks run detached. */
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

  /** What this node knows of peers that may be the curator's (`curator-peer-candidates.ts`). */
  curatorPeerDiscovery(this: DKGAgent, contextGraphId: string): CuratorPeerDiscovery {
    const wallet = walletOfContextGraphId(contextGraphId);
    const connectedPeers = () => (
      connectedPeersCoresFirst(this.node.libp2p, this.networkAdmissionCoordinator, this.peerCapabilityRegistry)
    );
    return {
      connectedPeers,
      directoryPeers: async (signal) => {
        if (wallet === undefined) return [];
        const connected = new Set(connectedPeers());
        const peerIds = await this.discovery.findCurrentAgentPeerIds(wallet, {
          limit: MAX_DIRECTORY_PEERS, signal, isLive: (peerId) => connected.has(peerId),
        }).catch(() => [] as string[]);
        return peerIds.filter((peerId) => peerId !== this.peerId
          && this.networkAdmissionCoordinator?.isRejectedPeer(peerId) !== true);
      },
      refreshDirectory: async (signal) => {
        if (wallet === undefined) return;
        await this.ensureAgentsInOnDemandPhonebook(
          [wallet], AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_WAIT_MS)]), 'peer',
        );
      },
      speaksProofProtocol: (peerId) => this.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF),
      dial: (peerId, signal) => this.dialCuratorCandidate(peerId, signal),
    };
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
      return proof !== null && verifiesCuratorNodeProof(proof, { deploymentId, contextGraphId, peerId, curatorAddress });
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      this.log.debug(
        createOperationContext('sync'),
        `Curator node proof from ${peerId.slice(-8)} failed: ${reasonOf(error)}`,
      );
      return false;
    }
  }

  /**
   * The ordinary join request, to a peer that has proved it is the curator's.
   * The profile and the signature take a while, so `isNext` is asked again when
   * the request is recorded, and `isWanted` when it goes out. One that did not go
   * out leaves the agent remembered for this graph as it was (`rememberJoinIntent`).
   */
  async sendListedMemberJoin(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    curatorPeerId: string,
    isNext: IsNextJoinRequest,
    isWanted: () => boolean,
  ): Promise<ListedMemberJoinResult> {
    try {
      // As the request-join route does: no request before this node's profile is out.
      await this.ensureProfilePublished();
      if (!isWanted()) return { kind: 'failed', reason: 'the graph no longer waits for it' };
      const delegation = await this.signJoinRequest(contextGraphId, agentAddress);
      const result = await this.forwardAutomaticJoinRequest(
        contextGraphId, delegation, this.localAgents.get(agentAddress)?.name, curatorPeerId, isNext, isWanted,
      );
      if (result.kind !== 'delivery') return result;
      if (result.delivered > 0 || result.queued === true || result.alreadyMember === true) return { kind: 'sent' };
      return { kind: 'failed', reason: result.refusal ?? result.errors[0] ?? 'no reason given' };
    } catch (error: unknown) {
      return { kind: 'failed', reason: reasonOf(error) };
    }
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

  /**
   * The curator approved this agent: the graph is fetched as it from now on.
   * An approval of a request that the node sent by itself leaves the graph to
   * the agent the user asked for by hand meanwhile, and is not remembered once
   * `isWithdrawn` says that the user has left. The approval is stored by now, so
   * a store that cannot be read does not stop it: an agent that is remembered
   * for the graph already then stays.
   */
  async rememberApprovedAgent(
    this: DKGAgent, contextGraphId: string, agentAddress: string, isWithdrawn: () => boolean,
  ): Promise<void> {
    const approved = agentAddress.toLowerCase();
    await withRequesterJoinGraphLock(this, contextGraphId, async () => {
      let isUsers = false;
      try {
        // Its own request is not read from the store: the approval has just been recorded.
        const own = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
        isUsers = own?.automatic === true && joinRequestOfUser(
          await this.readRequesterJoinRequestSummaries(contextGraphId, [...this.localAgents.keys()]),
        ) !== undefined;
      } catch (error) {
        isUsers = this.localApprovedAgentByCG.has(contextGraphId);
        this.log.debug(
          createOperationContext('sync'),
          `Could not read the join requests for "${contextGraphId}" beside its approval: ${reasonOf(error)}`,
        );
      }
      if (isWithdrawn() || isUsers) return;
      this.localApprovedAgentByCG.set(contextGraphId, approved);
    });
  }
}
