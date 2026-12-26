// SPDX-License-Identifier: Apache-2.0

/**
 * Agent side of `listed-member-join.ts` and `curator-node-proof.ts` (#2862):
 * answers the proof questions for this node's own graphs, and joins the
 * private graphs this node subscribed to while the chain lists its agents.
 */

import { deriveCuratorDidFromCgId, AGENT_DID_PREFIX, createOperationContext, type Logger } from '@origintrail-official/dkg-core';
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
  type CuratorNodeProofSource,
} from './curator-node-proof.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { ListedMemberJoiner, type ListedMemberJoinResult, type ListedMemberResolution } from './listed-member-join.js';
import { listedOwnerPeersOf, ownerOf } from './private-graph-owner-peer.js';
import type { IsNextJoinRequest } from './requester-join-state-record.js';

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

/** The key `localAgents` holds this wallet under, or undefined when it is not a local agent. */
function localAgentKeyOf(localAgents: ReadonlyMap<string, unknown>, wallet: string): string | undefined {
  const wanted = wallet.toLowerCase();
  if (localAgents.has(wanted)) return wanted;
  for (const address of localAgents.keys()) {
    if (address.toLowerCase() === wanted) return address;
  }
  return undefined;
}

/** The agent, and what proving this node and finding the curator's need of its protected members. */
export interface CuratorNodeHost {
  readonly agent: DKGAgent;
  readonly chain: { readonly deploymentId?: string };
  readonly localAgents: ReadonlyMap<string, { readonly privateKey?: string }>;
  readonly subscribedContextGraphs: { keys(): Iterable<string> };
  readonly peerCapabilityRegistry: { supportsCore(peerId: string): boolean };
  readonly log: Logger;
}

/** What this node proves: only graphs whose id names a wallet it holds the key of. `allow` limits the questions. */
export function curatorNodeProofSource(
  { agent, chain, localAgents, subscribedContextGraphs }: CuratorNodeHost,
  allow: CuratorNodeProofSource['allow'],
): CuratorNodeProofSource {
  return {
    deploymentId: () => chain.deploymentId,
    peerId: () => agent.peerId,
    allow,
    ownWalletGraphs: () => {
      const wallets = new Set<string>();
      for (const [address, { privateKey }] of localAgents) {
        if (privateKey) wallets.add(address.toLowerCase());
      }
      if (wallets.size === 0) return [];
      return [...subscribedContextGraphs.keys()].filter((contextGraphId) => {
        const wallet = walletOfContextGraphId(contextGraphId);
        return wallet !== undefined && wallets.has(wallet);
      });
    },
    curatorSigner: async (contextGraphId) => {
      const wallet = walletOfContextGraphId(contextGraphId);
      const address = wallet === undefined ? undefined : localAgentKeyOf(localAgents, wallet);
      const privateKey = address === undefined ? undefined : localAgents.get(address)?.privateKey;
      if (address === undefined || !privateKey) return null;
      // The same owner a join request is judged by.
      const owner = await agent.getContextGraphOwner(contextGraphId);
      return owner?.toLowerCase() === `${AGENT_DID_PREFIX}${wallet}`.toLowerCase() ? { address, privateKey } : null;
    },
  };
}

/** What this node knows of peers that may be the curator's (`curator-peer-candidates.ts`). */
export function curatorPeerDiscovery(
  { agent, peerCapabilityRegistry, log }: CuratorNodeHost, contextGraphId: string,
): CuratorPeerDiscovery {
  const wallet = walletOfContextGraphId(contextGraphId);
  const connectedPeers = () => (
    connectedPeersCoresFirst(agent.node.libp2p, agent.networkAdmissionCoordinator, peerCapabilityRegistry)
  );
  return {
    connectedPeers,
    directoryPeers: async (signal) => {
      if (wallet === undefined) return [];
      const connected = new Set(connectedPeers());
      const peerIds = await agent.discovery.findCurrentAgentPeerIds(wallet, {
        limit: MAX_DIRECTORY_PEERS, signal, isLive: (peerId) => connected.has(peerId),
      }).catch(() => [] as string[]);
      return peerIds.filter((peerId) => peerId !== agent.peerId
        && agent.networkAdmissionCoordinator?.isRejectedPeer(peerId) !== true);
    },
    refreshDirectory: async (signal) => {
      if (wallet === undefined) return;
      await agent.ensureAgentsInOnDemandPhonebook(
        [wallet], AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_WAIT_MS)]), 'owner',
      );
    },
    speaksProofProtocol: (peerId) => agent.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF),
    // The dial a join by hand uses: the proof question alone gives a peer that has to be
    // looked up too little time. One out of reach is not an error, and nobody asked for it by name.
    dial: async (peerId, signal) => {
      const ctx = createOperationContext('sync');
      try {
        return await dialCurator(
          { node: agent.node, peerResolver: agent.peerResolver, log },
          peerId, AbortSignal.any([signal, AbortSignal.timeout(DIAL_TIMEOUT_MS)]), ctx, undefined,
        );
      } catch (error: unknown) {
        signal.throwIfAborted();
        log.debug(ctx, `Dial of ${peerId.slice(-8)} for a curator node proof failed: ${reasonOf(error)}`);
        return false;
      }
    },
  };
}

/** One proof question. An old or unreachable peer is not an error. */
async function askForCuratorNodeProof(
  { agent, chain, log }: CuratorNodeHost, peerId: string, contextGraphId: string, signal: AbortSignal,
): Promise<boolean> {
  const { deploymentId } = chain;
  const curatorAddress = walletOfContextGraphId(contextGraphId);
  if (!deploymentId || curatorAddress === undefined) return false;
  try {
    const response = await agent.router.send(
      peerId,
      PROTOCOL_CURATOR_NODE_PROOF,
      encodeCuratorNodeProofRequest(curatorNodeProofQuestion({
        deploymentId, contextGraphId, askingPeerId: agent.peerId, askedPeerId: peerId,
      })),
      { timeoutMs: PROOF_ASK_TIMEOUT_MS, signal, maxReadBytes: CURATOR_NODE_PROOF_MAX_RESPONSE_BYTES },
    );
    const proof = decodeCuratorNodeProofResponse(response);
    const isOwners = proof !== null && verifiesCuratorNodeProof(proof, { deploymentId, contextGraphId, peerId, curatorAddress });
    if (isOwners) await listedOwnerPeersOf(agent).forget(ownerOf(contextGraphId), peerId);
    return isOwners;
  } catch (error: unknown) {
    if (signal.aborted) throw error;
    log.debug(createOperationContext('sync'), `Curator node proof from ${peerId.slice(-8)} failed: ${reasonOf(error)}`);
    return false;
  }
}

/** Starts the joins, asks for them, and takes the steps of one that only the agent can. */
export class ListedMemberJoinMethods extends DKGAgentBase {
  /** Assembled here, at the owner of the protected members. */
  static curatorNodeHost(agent: DKGAgent): CuratorNodeHost {
    return {
      agent, chain: agent.chain, localAgents: agent.localAgents, log: agent.log,
      subscribedContextGraphs: agent.subscribedContextGraphs, peerCapabilityRegistry: agent.peerCapabilityRegistry,
    };
  }

  /** The proof question for callers outside this file (`private-graph-owner-peer.ts`). */
  askForCuratorNodeProof(this: DKGAgent, peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean> {
    return askForCuratorNodeProof(ListedMemberJoinMethods.curatorNodeHost(this), peerId, contextGraphId, signal);
  }

  /** Answer proof questions and start joining, for this node's lifetime. Idempotent. */
  startListedMemberJoin(this: DKGAgent, lifetimeSignal: AbortSignal): void {
    const state = stateOf(this);
    if (state.joiner !== undefined) return;
    const host = ListedMemberJoinMethods.curatorNodeHost(this);
    const budget = new OwnerTieCheckBudget({
      perSender: PROOF_ANSWERS_PER_PEER_PER_MINUTE,
      perMinute: PROOF_ANSWERS_PER_MINUTE,
    });
    this.router.register(
      PROTOCOL_CURATOR_NODE_PROOF,
      createCuratorNodeProofHandler(curatorNodeProofSource(host, (peerId) => budget.allow(peerId))),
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
      holdsKeyOf: (agentAddress) => Boolean(this.localAgents.get(agentAddress)?.privateKey),
      resumeApproval: (contextGraphId, agentAddress, isNext) => (
        this.resumeListedMemberApproval(contextGraphId, agentAddress, isNext)
      ),
      curatorPeerCandidates: (contextGraphId, attempt, signal) => (
        curatorPeerCandidates(curatorPeerDiscovery(host, contextGraphId), attempt, signal)
      ),
      provesCuratorNode: (peerId, contextGraphId, signal) => (
        askForCuratorNodeProof(host, peerId, contextGraphId, signal)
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
    if (wallet === undefined || localAgentKeyOf(this.localAgents, wallet) !== undefined) return;
    const state = stateOf(this);
    if (state.joiner === undefined) state.early.add(contextGraphId);
    else state.joiner.request(contextGraphId);
  }

  /** Whether the graph is subscribed and its metadata has not arrived. */
  awaitsSubscribedMetadata(this: DKGAgent, contextGraphId: string): boolean {
    const row = this.subscribedContextGraphs.get(contextGraphId);
    return row?.subscribed === true && (row.metaSynced !== true || row.pendingMeta === true);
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
      const result = await this.forwardAutomaticJoinRequest(contextGraphId, agentAddress, curatorPeerId, isNext, isWanted);
      if (result.kind !== 'delivery') return result;
      const { delivered, queued, alreadyMember, refusal, errors } = result.delivery;
      if (delivered > 0 || queued === true || alreadyMember === true) return { kind: 'sent' };
      return { kind: 'failed', reason: refusal ?? errors[0] ?? 'no reason given' };
    } catch (error: unknown) {
      return { kind: 'failed', reason: reasonOf(error) };
    }
  }
}
