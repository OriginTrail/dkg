// SPDX-License-Identifier: Apache-2.0

/**
 * Agent side of `listed-member-join.ts` and `curator-node-proof.ts` (#2862):
 * answers the proof questions for this node's own graphs, and joins the
 * private graphs this node subscribed to while the chain lists its agents.
 */

import { deriveCuratorDidFromCgId, AGENT_DID_PREFIX, createOperationContext } from '@origintrail-official/dkg-core';
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite } from '@origintrail-official/dkg-chain';
import { OwnerTieCheckBudget } from './core-hosted-owner-peer-tie.js';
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
import { ListedMemberJoiner, type ListedMemberResolution } from './listed-member-join.js';

/** Peers of the curator's wallet, by the `agents` directory, asked per attempt. */
const MAX_DIRECTORY_PEERS = 3;
/** Other connected peers asked per attempt; the next attempt starts after them. */
const MAX_CONNECTED_PEERS = 8;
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
      isWaiting: (contextGraphId) => {
        const row = this.subscribedContextGraphs.get(contextGraphId);
        return row?.subscribed === true && (row.metaSynced !== true || row.pendingMeta === true);
      },
      resolveListing: (contextGraphId, signal) => this.resolveMemberListing(contextGraphId, signal),
      hasConfirmedMetadata: (contextGraphId, signal) => this.hasConfirmedMetaState(contextGraphId, { signal }),
      hasJoinRequest: async (contextGraphId, agentAddress) => (
        await this.readRequesterJoinRequestState(contextGraphId, agentAddress) !== null
      ),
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
      ? { kind: 'not-yet', reason: 'its member list names no agent whose key this node holds' }
      : { kind: 'listed', agents: [first, ...others] };
  }

  /**
   * The curator's peers by the local directory, then other connected peers
   * that speak the protocol, then the directory again after one bounded fetch
   * (an Edge keeps none of its own).
   */
  async *curatorPeerCandidates(
    this: DKGAgent,
    contextGraphId: string,
    attempt: number,
    signal: AbortSignal,
  ): AsyncGenerator<string> {
    const wallet = walletOfContextGraphId(contextGraphId);
    if (wallet === undefined) return;
    const usable = (peerId: string) => peerId !== this.peerId
      && this.networkAdmissionCoordinator?.isRejectedPeer(peerId) !== true;
    const fromDirectory = async () => {
      const connected = new Set(this.node.libp2p.getPeers().map((peer) => peer.toString()));
      const peerIds = await this.discovery.findCurrentAgentPeerIds(wallet, {
        limit: MAX_DIRECTORY_PEERS * 4,
        signal,
        isLive: (peerId) => connected.has(peerId),
      }).catch(() => [] as string[]);
      return peerIds.filter(usable).slice(0, MAX_DIRECTORY_PEERS);
    };
    const named = new Set(await fromDirectory());
    // A peer that has not told its protocols yet is asked all the same.
    for (const peerId of named) {
      if (await this.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF) !== false) yield peerId;
    }

    const others: string[] = [];
    for (const peerId of this.contextGraphNameResolutionPeers()) {
      if (named.has(peerId)) continue;
      if (await this.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF) === true) others.push(peerId);
    }
    const start = others.length <= MAX_CONNECTED_PEERS ? 0 : (attempt * MAX_CONNECTED_PEERS) % others.length;
    yield* [...others.slice(start), ...others.slice(0, start)].slice(0, MAX_CONNECTED_PEERS);

    await this.ensureAgentsInOnDemandPhonebook(
      [wallet], AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_WAIT_MS)]), 'peer',
    );
    signal.throwIfAborted();
    yield* (await fromDirectory()).filter((peerId) => !named.has(peerId));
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
        `Curator node proof from ${peerId.slice(-8)} failed: ${error instanceof Error ? error.message : String(error)}`,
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
    // As the request-join route does: no request before this node's profile is out.
    await this.ensureProfilePublished();
    const previousIntent = this.localApprovedAgentByCG.get(contextGraphId);
    const delegation = await this.signJoinRequest(contextGraphId, agentAddress);
    const result = await this.forwardJoinRequest(
      contextGraphId, delegation, this.localAgents.get(agentAddress)?.name, curatorPeerId,
    );
    if (result.delivered > 0 || result.queued === true || result.alreadyMember === true) return { accepted: true };
    // Signing recorded the agent as this graph's; without a request there is no such choice.
    if (previousIntent === undefined
      && this.localApprovedAgentByCG.get(contextGraphId) === agentAddress.toLowerCase()) {
      this.localApprovedAgentByCG.delete(contextGraphId);
    }
    return { accepted: false, reason: result.refusal ?? result.errors[0] ?? 'no reason given' };
  }
}
