// SPDX-License-Identifier: Apache-2.0

/**
 * A member who was on a private graph's list from the start may have no
 * approval of a join request, so nothing told its node which peer the graph's
 * owner is, and an Edge keeps no `agents` phonebook. The node asks the phonebook
 * for the owner's peer and connects to it. It takes only a peer that has shown
 * that it is the owner's. Only the network edges are replaced here.
 */
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, Logger, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { createCuratorNodeProofHandler, PROTOCOL_CURATOR_NODE_PROOF } from '../src/curator-node-proof.js';
import { curatorPeerCandidates } from '../src/curator-peer-candidates.js';
import { ListedMemberJoinMethods } from '../src/dkg-agent-listed-member-join.js';
import { DKGAgent } from '../src/index.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { ListedOwnerPeers, listedOwnerPeersOf, ownerOf } from '../src/private-graph-owner-peer.js';
import { buildAgentProfile } from '../src/profile.js';
import { AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS } from '../src/sync/on-demand-agents-phonebook.js';
import { emptyDetailedSync } from './_helpers/sync-on-connect-test-fixture.js';

const OWNER_WALLET = new ethers.Wallet(`0x${'a7'.repeat(32)}`);
const OWNER = OWNER_WALLET.address.toLowerCase();
const MEMBER = '0x00000000000000000000000000000000000000b1';
const GRAPH = `${OWNER}/listed-from-the-start`;
const GRAPH_2 = `${OWNER}/another-one`;
/** A private graph of somebody else. */
const OTHER_OWNER = '0x00000000000000000000000000000000000000c2';
const OTHER_GRAPH = `${OTHER_OWNER}/of-another-owner`;
const OWNER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcXZYBzi7hALYMHGtgxm';
/** The phonebook names this one for the owner's wallet too, with a newer profile. */
const OTHER_PEER = '12D3KooWDCuLesNUYHGEUY5ksEsfJGbShbZ9ep2Pu7uqCNGvgwnb';
const CORE_PEER = '12D3KooWCoreAAAAAAAA';
const MEMBER_PEER = '12D3KooWListedMember';
const PULLED = { insertedTriples: 1, failedPeers: 0, failedPhases: 0, timedOutPhases: 0, deniedPhases: 0 };

describe('connecting to the owner of a private graph', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map(async (agent) => {
      await agent.stop().catch(() => {});
      await agent.store.close().catch(() => {});
    }));
  });

  /** An Edge connected to one Core, whose phonebook lists the owner unless `listed` is false. */
  async function createMember(options: { listed?: boolean; beforeAnswer?: Promise<void>; store?: TripleStore } = {}) {
    const agent = await DKGAgent.create({
      name: 'ListedMember',
      nodeRole: 'edge',
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
      ...(options.store === undefined ? {} : { store: options.store }),
    });
    agents.push(agent);
    const internals = agent as unknown as Record<string, any>;
    const connected = new Set([CORE_PEER]);
    /** The owner's node answers the proof question with its key, unless a test says otherwise; no other peer can. */
    const owner = { answers: true, beforeAnswer: Promise.resolve() };
    const proofs: string[] = [];
    internals.router = {
      send: async (peerId: string, protocol: string, data: Uint8Array) => {
        expect(protocol).toBe(PROTOCOL_CURATOR_NODE_PROOF);
        proofs.push(peerId);
        await owner.beforeAnswer;
        if (peerId === OWNER_PEER && !owner.answers) throw new Error('protocol not supported');
        return createCuratorNodeProofHandler({
          deploymentId: () => agent.chain.deploymentId,
          peerId: () => peerId,
          ownWalletGraphs: () => (peerId === OWNER_PEER ? [GRAPH] : []),
          curatorSigner: async () => ({ address: OWNER_WALLET.address, privateKey: OWNER_WALLET.privateKey }),
          allow: () => true,
        })(data, { toString: () => MEMBER_PEER });
      },
    };
    internals.node = {
      peerId: MEMBER_PEER,
      isStarted: true,
      libp2p: {
        getConnections: () => [...connected].map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        getPeers: () => [...connected].map((peerId) => ({ toString: () => peerId })),
      },
      stop: async () => {},
    };
    internals.localAgents.clear();
    internals.localAgents.set(MEMBER, { agentAddress: MEMBER });
    internals.subscribedContextGraphs.set(GRAPH, { subscribed: true });
    internals.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    internals.canUseSharedMemoryForContextGraph = async () => true;
    internals.isPrivateContextGraph = async () => true;
    internals.refreshMetaFromCurator = async () => false;
    internals.onDemandAgentsPhonebookEnabled = () => true;
    internals.ensurePeerAdmittedForRecovery = async () => true;
    internals.waitForSyncProtocol = async () => true;
    const dials: string[] = [];
    internals.ensurePeerConnected = async (peerId: string) => {
      dials.push(peerId);
      connected.add(peerId);
    };
    /** The wallets of the peers that are not listed for the owner's. */
    const walletOf = new Map<string, string>();
    const profileOf = (peerId: string) => buildAgentProfile({
      peerId, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: walletOf.get(peerId) ?? OWNER,
      lastSeen: new Date(Date.now() + (peerId === OWNER_PEER ? 0 : 1_000)).toISOString(),
    }).quads;
    /** The peers that the Core's phonebook lists for the owner's wallet. */
    const phonebook = options.listed === false ? [] : [OWNER_PEER];
    /** The peers whose `agents` graph was read. */
    const phonebookReads: string[] = [];
    internals.syncFromPeerDetailed = async (peerId: string, graphIds: string[]) => {
      expect(graphIds).toEqual([SYSTEM_CONTEXT_GRAPHS.AGENTS]);
      phonebookReads.push(peerId);
      await options.beforeAnswer;
      const quads = phonebook.flatMap(profileOf);
      await agent.store.insert(quads);
      return {
        ...emptyDetailedSync({ completedPhases: 1, insertedTriples: quads.length }),
        fetchedDataTriples: quads.length,
        fetchedMetaTriples: 0,
        complete: true,
      };
    };
    const plan = async (peerId: string, graphs = [GRAPH]) => (await agent.planSharedMemorySyncContextGraphs(
      peerId, graphs, createOperationContext('sync'),
    )).targets.map(({ contextGraphId }) => contextGraphId);
    /** Waits for the look-ups the passes started and did not wait for. */
    const background: Promise<void>[] = [];
    const pullIfDue = internals.pullFromPrivateGraphOwnerIfDue.bind(agent);
    internals.pullFromPrivateGraphOwnerIfDue = (graphId: string, ownerIsKnown: boolean) => {
      const run = pullIfDue(graphId, ownerIsKnown);
      background.push(run);
      return run;
    };
    const settled = () => Promise.all(background);
    /** This node has the owner's profile, without a search. */
    const listOwner = () => agent.store.insert(profileOf(OWNER_PEER));
    const list = (peerId: string) => agent.store.insert(profileOf(peerId));
    return { agent, internals, connected, owner, proofs, dials, phonebookReads, plan, settled, listOwner, phonebook, walletOf, list };
  }

  it('asks the phonebook for the owner\'s peer, connects to it and then pulls from it alone', async () => {
    const h = await createMember();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(await h.plan(CORE_PEER)).toEqual([]);
  });

  it('honours cancellation during discovery and before a local owner lookup', async () => {
    const { internals } = await createMember();
    const controller = new AbortController();
    const failure = new Error('owner lookup cancelled');
    const current = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds').mockImplementationOnce(async () => {
      controller.abort(failure);
      return [];
    });
    const refresh = vi.spyOn(internals, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(undefined);
    const peers = { isConnected: () => false, failedRecently: () => true };
    const lookup = () => internals.lookUpGraphOwnerPeers(GRAPH, peers, controller.signal);
    await expect(lookup()).rejects.toBe(failure);
    expect(current).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
    internals.localAgents.set(OWNER_WALLET.address, { agentAddress: OWNER_WALLET.address });
    await expect(lookup()).rejects.toBe(failure);
    expect(current).toHaveBeenCalledOnce();

    internals.localAgents.delete(OWNER_WALLET.address);
    const next = new AbortController();
    current.mockImplementationOnce(async () => {
      next.abort(failure);
      return [OWNER_PEER];
    });
    await expect(internals.lookUpGraphOwnerPeers(GRAPH, {
      isConnected: () => true, failedRecently: () => false,
    }, next.signal)).rejects.toBe(failure);
    expect(current).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('ignores usable remote peers when the owner becomes local during discovery', async () => {
    const { internals } = await createMember();
    const current = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds').mockImplementation(async () => {
      internals.localAgents.set(OWNER_WALLET.address, { agentAddress: OWNER_WALLET.address });
      return [OWNER_PEER];
    });
    const refresh = vi.spyOn(internals, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(undefined);
    const peers = { isConnected: () => true, failedRecently: () => false };
    expect(await internals.lookUpGraphOwnerPeers(GRAPH, peers)).toEqual([]);
    expect(current).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(['owner', 'peer'] as const)('checks a connected peer previously asked in vain for a %s lookup', async need => {
    const { agent, internals } = await createMember();
    const wallet = ownerOf(GRAPH);
    listedOwnerPeersOf(agent).askedInVain(wallet, OWNER_PEER);
    const peers = { isConnected: () => true, failedRecently: () => false };
    vi.spyOn(internals, 'graphOwnerRoutePortsV1').mockReturnValue(peers);
    const lookup = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds').mockResolvedValue([OWNER_PEER, MEMBER_PEER]);
    const refresh = vi.spyOn(internals, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(undefined);
    expect(await internals.lookUpGraphOwnerPeers(GRAPH, peers, undefined, need)).toEqual([OWNER_PEER]);
    expect(refresh).toHaveBeenCalledTimes(need === 'owner' ? 1 : 0);
    const phonebook = internals.createOnDemandAgentsPhonebookDeps();
    expect(await phonebook.phonebookHasWallet(wallet, undefined, need)).toBe(need === 'peer');
    const { isLive } = lookup.mock.calls.at(-1)![1] as { isLive: (peerId: string) => boolean };
    expect(isLive(OWNER_PEER)).toBe(need === 'peer');
    expect(isLive(CORE_PEER)).toBe(true);
  });

  it.each([false, true])('reconsiders a recently failed owner peer when connected=%s', async connected => {
    const { internals } = await createMember();
    const peers = {
      isConnected: (id: string) => id === OWNER_PEER && connected,
      failedRecently: (id: string) => id === OWNER_PEER,
    };
    vi.spyOn(internals, 'graphOwnerRoutePortsV1').mockReturnValue(peers);
    const lookup = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds').mockResolvedValue([OWNER_PEER]);
    const refresh = vi.spyOn(internals, 'ensureAgentsInOnDemandPhonebook').mockImplementation(async () => {
      lookup.mockResolvedValue([CORE_PEER]);
    });
    const phonebook = internals.createOnDemandAgentsPhonebookDeps();
    expect(await phonebook.phonebookHasWallet(ownerOf(GRAPH), undefined, 'owner')).toBe(connected);
    expect(await internals.lookUpGraphOwnerPeers(GRAPH, peers, undefined, 'owner'))
      .toEqual([connected ? OWNER_PEER : CORE_PEER]);
    expect(refresh).toHaveBeenCalledTimes(connected ? 0 : 1);
  });

  it('does one current lookup per pass, including after a phonebook refresh', async () => {
    const { internals } = await createMember();
    const legacy = vi.spyOn(internals, 'resolveCuratorPeerIdsForCg');
    const current = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds')
      .mockResolvedValueOnce([]).mockResolvedValueOnce([OWNER_PEER, MEMBER_PEER, CORE_PEER]);
    const refresh = vi.spyOn(internals, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(undefined);
    const peers = { isConnected: () => true, failedRecently: () => false };
    expect(await internals.lookUpGraphOwnerPeers(GRAPH, peers)).toEqual([OWNER_PEER, CORE_PEER]);
    expect(legacy).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledOnce();
    const [first, second] = current.mock.invocationCallOrder;
    expect(refresh.mock.invocationCallOrder[0]).toBeGreaterThan(first!);
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(second!);
  });

  it('does not search for a local wallet owner', async () => {
    const { internals } = await createMember();
    const current = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds');
    const legacy = vi.spyOn(internals, 'resolveCuratorPeerIdsForCg');
    internals.localAgents.set(OWNER_WALLET.address, { agentAddress: OWNER_WALLET.address });
    const peers = { isConnected: () => true, failedRecently: () => false };
    expect(await internals.lookUpGraphOwnerPeers(GRAPH, peers)).toEqual([]);
    expect(current).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('filters the local node from legacy lookup results and honors cancellation during the read', async () => {
    const { internals } = await createMember();
    const current = vi.spyOn(internals.discovery, 'findCurrentAgentPeerIds');
    const legacy = vi.spyOn(internals, 'resolveCuratorPeerIdsForCg');
    const peers = { isConnected: () => true, failedRecently: () => false };
    const answer = { peerIds: [MEMBER_PEER, OWNER_PEER], curatorIsLocal: false, legacyTripleResolved: true };
    legacy.mockResolvedValueOnce(answer);
    expect(await internals.lookUpGraphOwnerPeers('legacy', peers)).toEqual([OWNER_PEER]);
    const controller = new AbortController();
    const failure = new Error('legacy lookup cancelled');
    legacy.mockImplementationOnce(async () => {
      controller.abort(failure);
      return answer;
    });
    await expect(internals.lookUpGraphOwnerPeers('legacy', peers, controller.signal)).rejects.toBe(failure);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(current).not.toHaveBeenCalled();
  });

  it('does not hold up a background pass, and the next one pulls from the owner', async () => {
    let answer!: () => void;
    const h = await createMember({ beforeAnswer: new Promise<void>((resolve) => { answer = resolve; }) });
    expect(await h.plan(CORE_PEER)).toEqual([]);
    expect(await h.plan(CORE_PEER)).toEqual([]);
    await vi.waitFor(() => expect(h.phonebookReads).toEqual([CORE_PEER]));
    expect(h.dials).toEqual([]);
    answer();
    await vi.waitFor(() => expect(h.dials).toEqual([OWNER_PEER]));
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
  });

  it('looks for an owner once per pause, however many passes and peers there are', async () => {
    const h = await createMember({ listed: false });
    const lookUp = vi.spyOn(h.internals, 'lookUpGraphOwnerPeers');
    /** One pass, with the look-up it may have started. */
    const pass = async (peerId: string) => {
      await h.plan(peerId);
      await h.settled();
    };
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);
    await pass(CORE_PEER);
    await pass(OWNER_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);

    // A new subscription, as after an approved join, does not wait for the pause.
    h.agent.requestOnDemandAgentsPhonebook(GRAPH, 'reconcile');
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);
    h.agent.requestOnDemandAgentsPhonebook(GRAPH, 'subscribe');
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(2);

    // Neither does a caller that waits for the owner.
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(lookUp).toHaveBeenCalledTimes(3);

    // A profile that arrives in the meantime is used at once.
    await h.listOwner();
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(lookUp).toHaveBeenCalledTimes(3);
  });

  it('pulls from an owner that was connected before the phonebook named it', async () => {
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    // The sync of the connection itself: the owner is not known yet.
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
    expect(pull).toHaveBeenCalledWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
    expect(h.dials).toEqual([]);
  });

  /** Passes over the Core, each after the pause of the one before. */
  const passes = async (h: Awaited<ReturnType<typeof createMember>>, count: number) => {
    for (let pass = 0; pass < count; pass += 1) {
      await h.plan(CORE_PEER);
      await h.settled();
      vi.setSystemTime(Date.now() + 60_000);
    }
  };

  it('connects to an owner whose profile arrives after a look-up in vain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember({ listed: false });
    await passes(h, 1);
    expect(h.dials).toEqual([]);
    await h.listOwner();
    await passes(h, 2);
    expect(h.dials).toEqual([OWNER_PEER]);
  });

  it('pulls from a connected owner whose profile arrives after a look-up in vain, once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember({ listed: false });
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await passes(h, 1);
    expect(pull).not.toHaveBeenCalled();
    await h.listOwner();
    await passes(h, 3);
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
  });

  it.each([
    ['broke off', { ...PULLED, insertedTriples: 0, failedPhases: 1 }],
    ['ran out of time', { ...PULLED, timedOutPhases: 1 }],
    ['was refused', { ...PULLED, insertedTriples: 0, deniedPhases: 1 }],
    ['found no free slot', { ...PULLED, insertedTriples: 0, deferredBackpressure: 1 }],
  ])('pulls again from a connected owner when the pull %s, three times at most', async (_how, inVain) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(inVain);
    await passes(h, 2);
    expect(pull).toHaveBeenCalledTimes(2);
    pull.mockResolvedValueOnce(PULLED);
    await passes(h, 3);
    expect(pull).toHaveBeenCalledTimes(3);

    // For a graph that never gets a complete answer, too, the regular passes take over.
    const other = await createMember();
    other.connected.add(OWNER_PEER);
    const pullInVain = vi.spyOn(other.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(inVain);
    await passes(other, 6);
    expect(pullInVain).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['stopped', (h: Awaited<ReturnType<typeof createMember>>) => { h.internals.node.stopSignal = AbortSignal.abort(); }],
    ['left the graph', (h: Awaited<ReturnType<typeof createMember>>) => { h.internals.subscribedContextGraphs.delete(GRAPH); }],
  ])('looks for no owner and pulls nothing once the node has %s', async (_what, change) => {
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    change(h);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.phonebookReads).toEqual([]);
    expect(pull).not.toHaveBeenCalled();
  });

  it('leaves the pull from an owner it connected to itself to that connection', async () => {
    const h = await createMember();
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.plan(CORE_PEER);
    await h.settled();
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(pull).not.toHaveBeenCalled();
  });

  it('goes on to the next peer when the first one it reaches has not shown that it is the owner\'s', async () => {
    const h = await createMember();
    h.phonebook.unshift(OTHER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([OTHER_PEER, OWNER_PEER]);
    expect(h.proofs).toEqual([OTHER_PEER, OWNER_PEER]);
    expect(pull).not.toHaveBeenCalled();
    // The syncs of the two new connections.
    expect(await h.plan(OTHER_PEER)).toEqual([]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('leaves a listed peer out for every graph of the owner, on every connection, until it has shown it', async () => {
    const h = await createMember();
    h.phonebook.splice(0, 1, OTHER_PEER);
    h.internals.subscribedContextGraphs.set(GRAPH_2, { subscribed: true });
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.proofs).toEqual([OTHER_PEER]);
    expect(await h.plan(OTHER_PEER, [GRAPH, GRAPH_2])).toEqual([]);
    h.connected.delete(OTHER_PEER);
    h.connected.add(OTHER_PEER);
    expect(await h.plan(OTHER_PEER, [GRAPH, GRAPH_2])).toEqual([]);
    signedPeerWalletsOf(h.agent).note(GRAPH, OTHER_PEER, OWNER);
    expect(await h.plan(OTHER_PEER, [GRAPH, GRAPH_2])).toEqual([GRAPH, GRAPH_2]);
  });

  it('leaves a listed peer out that connects by itself while the phonebook is still read', async () => {
    let answer!: () => void;
    const h = await createMember();
    h.phonebook.splice(0, 1, OTHER_PEER);
    const insert = h.agent.store.insert.bind(h.agent.store);
    vi.spyOn(h.agent.store, 'insert').mockImplementation(async (quads) => {
      await insert(quads);
      if (quads.some(({ object }) => object.includes(OTHER_PEER))) await new Promise<void>((resolve) => { answer = resolve; });
    });
    const search = h.agent.connectPrivateGraphOwner(GRAPH);
    await vi.waitFor(() => expect(answer).toBeDefined());
    h.connected.add(OTHER_PEER);
    expect(await h.plan(OTHER_PEER)).toEqual([]);
    answer();
    await search;
    expect(await h.plan(OTHER_PEER)).toEqual([]);
  });

  it('goes on pulling from an owner whose node is older and does not know the question', async () => {
    const h = await createMember();
    await h.listOwner();
    h.owner.answers = false;
    h.internals.peerAdvertisesProtocol = async () => false;
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    for (let search = 0; search < 2; search += 1) {
      expect(await h.agent.connectPrivateGraphOwner(GRAPH)).toEqual({ toPullFrom: [], unreached: true });
      expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    }
    expect(h.dials[0]).toBe(OWNER_PEER);
  });

  it('asks silent peers last the next time, so that the search gets to the owner', async () => {
    const h = await createMember();
    const silent = Array.from({ length: 3 }, (_, index) => `${OTHER_PEER.slice(0, -1)}${index + 1}`);
    h.phonebook.unshift(...silent);
    const end = [new AbortController(), new AbortController()];
    let search = 0;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === 60_000 ? end[search]!.signal : timeout(ms)));
    const asked: string[][] = [[], []];
    const ask = h.internals.askForCuratorNodeProof.bind(h.agent);
    h.internals.askForCuratorNodeProof = async (peerId: string, graphId: string, signal: AbortSignal) => {
      asked[search]!.push(peerId);
      if (peerId === OWNER_PEER) return ask(peerId, graphId, signal);
      // The time of a search is enough for two silent peers.
      if (asked[search]!.length === 3) end[search]!.abort();
      return false;
    };
    expect((await h.agent.connectPrivateGraphOwner(GRAPH)).unreached).toBe(true);
    search = 1;
    expect((await h.agent.connectPrivateGraphOwner(GRAPH)).unreached).toBe(false);
    expect(asked[0]).toHaveLength(3);
    expect(asked[1]!.at(-1)).toBe(OWNER_PEER);
    expect(asked[1]!.length).toBeLessThan(3);
  });

  it('asks a peer that has not shown it again after a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.owner.answers = false;
    await h.agent.connectPrivateGraphOwner(GRAPH);
    // After the first time in vain a minute, after the second ten.
    for (const [minutes, asked] of [[1, 2], [10, 3]] as const) {
      vi.setSystemTime(Date.now() + minutes * 60_000 - 1);
      await h.agent.connectPrivateGraphOwner(GRAPH);
      expect(h.proofs).toHaveLength(asked - 1);
      vi.setSystemTime(Date.now() + 1);
      await h.agent.connectPrivateGraphOwner(GRAPH);
      expect(h.proofs).toHaveLength(asked);
    }
    h.owner.answers = true;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect((await h.agent.connectPrivateGraphOwner(GRAPH)).unreached).toBe(false);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('reads the phonebook again while a listed peer is connected that has not shown it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.phonebook.splice(0, 1, OTHER_PEER);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.connected).toContain(OTHER_PEER);
    h.phonebook.push(OWNER_PEER);
    vi.setSystemTime(Date.now() + AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toHaveLength(2);
    expect(h.dials).toEqual([OTHER_PEER, OWNER_PEER]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('pulls from the connected peer that has shown that it is the owner\'s, and from no other', async () => {
    const h = await createMember();
    h.phonebook.unshift(OTHER_PEER);
    for (const peerId of [OTHER_PEER, OWNER_PEER]) h.connected.add(peerId);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([]);
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
  });

  it('pulls itself when the sync of the new connection came before the peer had shown that it is the owner\'s', async () => {
    const h = await createMember();
    let answer!: () => void;
    h.owner.beforeAnswer = new Promise<void>((resolve) => { answer = resolve; });
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    const search = h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    await vi.waitFor(() => expect(h.proofs).toEqual([OWNER_PEER]));
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    answer();
    await search;
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  /** An owner's node that does not support the question, which the search has connected to. */
  const reachedInVain = async () => {
    const h = await createMember();
    h.owner.answers = false;
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    return h;
  };

  it('says so when a listed peer has not shown it, and pulls from it once the user names it', async () => {
    const h = await reachedInVain();
    const refused = await h.agent.syncSharedMemoryFromPeerDetailed(OWNER_PEER, [GRAPH]);
    expect(refused.notAsked).toMatch(/is listed for the private graph's owner and has not shown .* name its peer id .* counts for all graphs of this owner/);
    await h.agent.takeNamedOwnerPeer(GRAPH, OWNER_PEER);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  /** The entries that the fetch of a search for GRAPH's owner brings, one of them of another owner. */
  const withAnotherOwner = async (store?: TripleStore) => {
    const h = await createMember({ store });
    h.phonebook.push(OTHER_PEER);
    h.walletOf.set(OTHER_PEER, OTHER_OWNER);
    h.internals.subscribedContextGraphs.set(OTHER_GRAPH, { subscribed: true });
    return h;
  };

  it('leaves the listed peers of every owner out that one fetch brings, until each has shown it or is named', async () => {
    const h = await withAnotherOwner();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(await h.plan(OTHER_PEER, [OTHER_GRAPH])).toEqual([]);
    await h.agent.takeNamedOwnerPeer(OTHER_GRAPH, OTHER_PEER);
    expect(await h.plan(OTHER_PEER, [OTHER_GRAPH])).toEqual([OTHER_GRAPH]);
  });

  it('goes on pulling from a peer of another owner across such a fetch', async () => {
    const h = await withAnotherOwner();
    await h.list(OTHER_PEER);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(await h.plan(OTHER_PEER, [OTHER_GRAPH])).toEqual([OTHER_GRAPH]);
  });

  it('leaves a listed peer out that the fetch of an automatic join brings, until it has shown it', async () => {
    const h = await createMember();
    h.internals.node.libp2p.peerId = { toString: () => MEMBER_PEER };
    const discovery = { ...ListedMemberJoinMethods.curatorPeerDiscovery(h.agent, GRAPH), dial: async () => true };
    const candidates: string[] = [];
    const { signal } = new AbortController();
    for await (const peerId of curatorPeerCandidates(discovery, 0, signal)) candidates.push(peerId);
    expect(candidates).toContain(OWNER_PEER);
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    expect(await h.agent.askForCuratorNodeProof(OWNER_PEER, GRAPH, signal)).toBe(true);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it.each([
    ['a share route', false, [GRAPH]],
    ['a share route and a search together', true, []],
  ])('reads the phonebook once for %s', async (_whom, searches, planned) => {
    let answer!: () => void;
    const h = await createMember({ beforeAnswer: new Promise<void>((resolve) => { answer = resolve; }) });
    h.owner.answers = false;
    const other = h.agent.ensureAgentsInOnDemandPhonebook([OWNER], undefined, 'peer');
    await vi.waitFor(() => expect(h.phonebookReads).toEqual([CORE_PEER]));
    const search = searches ? h.agent.connectPrivateGraphOwner(GRAPH) : undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer();
    await Promise.all([other, search]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(await h.plan(OWNER_PEER)).toEqual(planned);
  });

  it('still leaves a listed peer out after a restart, unless the user had named it', async () => {
    const store = new OxigraphStore();
    const before = await withAnotherOwner(store);
    before.owner.answers = false;
    await before.agent.connectPrivateGraphOwner(GRAPH);
    await before.agent.takeNamedOwnerPeer(OTHER_GRAPH, OTHER_PEER);

    const after = await withAnotherOwner(store);
    const pull = vi.spyOn(after.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    expect(await after.plan(OTHER_PEER, [OTHER_GRAPH])).toEqual([OTHER_GRAPH]);
    expect(await after.plan(OWNER_PEER)).toEqual([]);
    // That started a search, and the peer can show it now.
    await after.settled();
    expect(after.phonebookReads).toEqual([]);
    expect(after.proofs).toEqual([OWNER_PEER]);
    expect(await after.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(pull).not.toHaveBeenCalledWith(OTHER_PEER, expect.anything(), expect.anything());
  });

  it('keeps the owner of a public graph for a share after a search for a private graph of the same owner in vain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await reachedInVain();
    vi.setSystemTime(Date.now() + AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS);
    const route = h.internals.graphOwnerRoutePortsV1();
    expect(await route.ownerPeerIds(`${OWNER}/a-public-one`, new AbortController().signal)).toEqual([OWNER_PEER]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
  });

  it('pulls once the owner\'s wallet has signed a sync request on such a connection', async () => {
    const h = await reachedInVain();
    signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, MEMBER);
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, OWNER);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it.each([
    ['its wallet signed a sync request', (h: Awaited<ReturnType<typeof createMember>>) => {
      signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, OWNER);
    }],
    ['it approved this node\'s join', (h: Awaited<ReturnType<typeof createMember>>) => {
      h.internals.localApprovedAgentByCG.set(GRAPH, MEMBER);
      h.internals.readRequesterJoinRequestState = async () => ({ status: 'approved', curatorPeerId: OWNER_PEER });
    }],
  ])('does not ask a peer for the proof when %s', async (_why, show) => {
    const h = await createMember();
    show(h);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(h.proofs).toEqual([]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('does not ask again while the proof holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    for (const [minutes, asked] of [[0, 1], [14, 1], [2, 2]] as const) {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      expect(await h.agent.connectPrivateGraphOwner(GRAPH)).toEqual({ toPullFrom: [OWNER_PEER], unreached: false });
      expect(h.proofs).toHaveLength(asked);
    }
  });

  it('shares one lookup between calls for the same graph', async () => {
    const h = await createMember();
    await Promise.all([h.agent.connectPrivateGraphOwner(GRAPH), h.agent.connectPrivateGraphOwner(GRAPH)]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([OWNER_PEER]);
  });

  it('dials an owner the phonebook already names without reading it again', async () => {
    const h = await createMember();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    h.connected.delete(OWNER_PEER);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.dials).toEqual([OWNER_PEER, OWNER_PEER]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
  });

  it.each([
    ['on the owner\'s own node', (internals: Record<string, any>) => { internals.localAgents.set(OWNER, { agentAddress: OWNER }); }],
    ['for a public graph', (internals: Record<string, any>) => { internals.isPrivateContextGraph = async () => false; }],
    ['for a graph with pinned providers', (internals: Record<string, any>) => {
      internals.resolveRfc64CompleteSwmProviderPeerIdsV1 = () => [CORE_PEER];
    }],
  ])('asks nobody %s', async (_label, change) => {
    const h = await createMember();
    change(h.internals);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([]);
    expect(h.dials).toEqual([]);
  });

  it('says why a peer was not asked, and keeps the pause between two phonebook reads', async () => {
    const h = await createMember({ listed: false });
    h.internals.createSwmTargetExecutorSessionV1 = () => ({
      recoverPrivateTarget: async () => { throw new Error('nobody may be asked'); },
    });
    await h.agent.connectPrivateGraphOwner(GRAPH);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([]);
    const unknownOwner = await h.agent.syncSharedMemoryFromPeerDetailed(CORE_PEER, [GRAPH]);
    expect(unknownOwner).toMatchObject({ insertedTriples: 0, failedPeers: 0 });
    expect(unknownOwner.notAsked).toMatch(/does not know the peer of the private graph's owner/);

    await h.listOwner();
    const otherPeer = await h.agent.syncSharedMemoryFromPeerDetailed(CORE_PEER, [GRAPH]);
    expect(otherPeer.notAsked).toMatch(/is not the private graph's owner/);
  });
});

describe('the listed peers that have not shown whose they are', () => {
  const PEERS = ['12D3KooWA', '12D3KooWB', '12D3KooWC'];
  /** A fetch for the look-up of an owner, after which these peers are listed. */
  const fetchBrings = (peers: ListedOwnerPeers, ...peerIds: string[]) => {
    let listed: { agentAddress: string; peerId: string }[] = [];
    return peers.whileFetching(async () => listed, () => true, async () => {
      listed = peerIds.map((peerId) => ({ agentAddress: OWNER, peerId }));
    });
  };
  const leftOut = async (peers: ListedOwnerPeers) => (
    (await Promise.all(PEERS.map(async (peerId) => (await peers.isLeftOut(OWNER, peerId) ? peerId.slice(-1) : '')))).join('')
  );
  afterEach(() => { vi.restoreAllMocks(); });

  it('are remembered when the store does not take them, and written the next time', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const store = new OxigraphStore();
    const peers = new ListedOwnerPeers(store);
    vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('store busy'));
    await fetchBrings(peers, PEERS[0]!);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.stringContaining('store busy'));
    expect(await leftOut(peers)).toBe('A');
    expect(await leftOut(new ListedOwnerPeers(store))).toBe('');
    await fetchBrings(peers, PEERS[1]!);
    expect(await leftOut(new ListedOwnerPeers(store))).toBe('AB');
    await store.close();
  });

  it('are told apart by the next fetch when the phonebook could not be read after one', async () => {
    const store = new OxigraphStore();
    const peers = new ListedOwnerPeers(store);
    const reads = vi.fn(async () => PEERS.slice(0, 2).map((peerId) => ({ agentAddress: OWNER, peerId })))
      .mockResolvedValueOnce([{ agentAddress: OWNER, peerId: PEERS[0]! }])
      .mockRejectedValueOnce(new Error('store busy'));
    await expect(peers.whileFetching(reads, () => true, async () => undefined)).rejects.toThrow('store busy');
    expect(await leftOut(peers)).toBe('BC');
    await peers.whileFetching(reads, () => false, async () => undefined);
    expect(await leftOut(peers)).toBe('B');
    await store.close();
  });

  it('are read again when the store could not be read, and a name that the user gives in a fetch holds after it', async () => {
    const store = new OxigraphStore();
    await fetchBrings(new ListedOwnerPeers(store), PEERS[0]!);
    const peers = new ListedOwnerPeers(store);
    vi.spyOn(store, 'query').mockRejectedValueOnce(new Error('store busy'));
    await expect(peers.isLeftOut(OWNER, PEERS[0]!)).rejects.toThrow('store busy');
    expect(await leftOut(peers)).toBe('A');
    let listed: { agentAddress: string; peerId: string }[] = [];
    await peers.whileFetching(async () => listed, () => true, async () => {
      listed = PEERS.map((peerId) => ({ agentAddress: OWNER, peerId }));
      expect(await leftOut(peers)).toBe('ABC');
      await peers.forget(OWNER, PEERS[1]!);
    });
    expect(await leftOut(peers)).toBe('AC');
    await store.close();
  });
});
